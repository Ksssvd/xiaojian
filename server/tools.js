// Agent 的剪辑工具集。真正的剪辑 / 字幕 / 调色 / 定稿在 editor.js，这里只负责工具说明和把结果讲给模型听。
import fs from 'node:fs';
import path from 'node:path';
import { defineTool } from '@shareai-lab/kode-sdk';
import { session, broadcastTurn, draftOf, setDraft, sessionChanged } from './state.js';
import { availableImages, createExplainer, confirmExplainer, editExplainer, summarize } from './explainer/pipeline.js';
import { loadProject } from './explainer/project.js';
import { createCodeFilm, editCodeFilm } from './explainer/codefilm.js';
import { catalogText, fillShotParams } from './explainer/storyboard.js';
import { hasFrameRenderer, NO_RENDERER } from './explainer/render.js';
import { CARD_BANNED, LAYOUTS, anchorOf, cardText, cardTitle, checkCard, fitCards, newCardId, planInserts, placeInserts, spokenWords } from './inserts.js';
import { SUBTITLE_STYLES } from '../web/subtitleStyles.js';
import { SFX_LEVELS } from './explainer/sfx.js';
import { BGM_OPTIONS, soundNote } from './explainer/bgm.js';
import { numbersIn } from './explainer/validate.js';
import { TEMPLATES, THEMES, getTemplate } from '../web/explainer/catalog.js';
import { PACES } from '../web/edl.js';
import { COLOR_PRESETS } from './media.js';
import { checkKeywords, switchStyle, joinTokens } from './subs.js';
import { analyze, contentCuts } from './cleanup.js';
import { applyFixes, loadDraft } from './edits.js';
import { getVideo, makeOutput, trimSource, composeClipMap, cutSegments, addSubtitles, applyColor, commitVersion, describeCuts, hiddenFromGuest, syncDraft, loudGapsOf, setInserts, recipeOf, keepColor, EDIT_DIR } from './editor.js';

export { composeClipMap };

export function packTranscript(src) {
  if (!src.words || !src.words.length) return `【${src.id}】还没有文字稿（转写中或无人声）`;
  const lines = [`【${src.id} · ${src.name} · 时长 ${src.duration.toFixed(1)}s · 语言 ${src.language || '?'}】`];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    const last = cur[cur.length - 1];
    lines.push(cur.map((w) => `${w.s.toFixed(2)}|${w.w}`).join(' ') + ` ‖${last.e.toFixed(2)}`);
    cur = [];
  };
  for (const w of src.words) {
    const prev = cur[cur.length - 1];
    if (prev && w.s - prev.e > 0.5) {
      const gapStart = prev.e;
      flush();
      lines.push(`—— 停顿 ${(w.s - gapStart).toFixed(2)}s（${gapStart.toFixed(2)} → ${w.s.toFixed(2)}）——`);
    }
    cur.push(w);
    if (cur.length >= 25) flush();
  }
  flush();
  return lines.join('\n');
}

const PAGE_CHARS = 40_000; // 一次最多给模型这么长的文字稿，约半小时口播
/** 从第 start 秒起的一页文字稿。返回 { text, more: 还有下文时的提示, from, to: 这一页覆盖的秒数 } */
export function pageOf(src, words, start = 0, limit = PAGE_CHARS) {
  let list = words.filter((w) => w.e > start || w.s >= start); // 有的词起止时间一样
  if (!list.length) return { text: `【${src.id}】${start} 秒之后没有说话内容了`, more: '', from: start, to: Infinity };
  let text = packTranscript({ ...src, words: list });
  while (text.length > limit) {
    list = list.slice(0, Math.max(1, Math.floor(list.length * Math.min(0.95, limit / text.length))));
    text = packTranscript({ ...src, words: list });
    if (list.length === 1) break;
  }
  const next = words[words.indexOf(list.at(-1)) + 1];
  const at = next && Math.floor(next.s * 100) / 100; // 往前取整，下一页才不会漏掉开头那个词
  return { text, from: start, to: next ? at : Infinity, more: next ? `\n【${src.id} 还没读完：后面从 ${at.toFixed(2)} 秒开始，用 read_transcript(source_id=${src.id}, start=${at.toFixed(2)}) 接着读】` : '' };
}

const round2 = (x) => Math.round(x * 100) / 100;
const textOf = (words, [a, b]) => joinTokens(words.slice(a, b + 1).map((w) => w.w));

/** 文字稿末尾附上本机检测结果：单独的语气词、疑似重录、有声音但没识别出字的停顿。只提示，不替模型决定 */
export function detectionNotes(src, loud, { from = 0, to = Infinity } = {}) {
  const { words } = src;
  const secOf = (it) => (it.words ? words[it.words[0]].s : it.gap < 0 ? 0 : words[it.gap].e);
  const items = analyze(words, src.duration, loud).filter((it) => secOf(it) >= from && secOf(it) < to);
  const at = ([a, b]) => `${words[a].s.toFixed(2)}–${words[b].e.toFixed(2)}「${textOf(words, [a, b]).slice(0, 40)}」`;
  const pick = (kind, fn) => items.filter((x) => x.kind === kind && !x.sure).slice(0, 20).map(fn);
  const lines = [
    ...pick('filler', (it) => `- 单独一声 ${at(it.words)}：不是在回答别人的话就写进 cut`),
    ...pick('retake', (it) => `- 疑似重录 ${at(it.words)}：${it.reason}。若要删就删这一遍，后面的 ${at(it.keep)} 是要留的`),
    ...pick('loud', (it) => `- 停顿 ${(it.gap < 0 ? 0 : words[it.gap].e).toFixed(2)}–${(words[it.gap + 1]?.s ?? src.duration).toFixed(2)} 里有声音但没识别出字：不要当静音剪掉`),
  ];
  return lines.length ? `\n【${src.id} 检测提示】\n${lines.join('\n')}` : '';
}

/** 剪掉的正文（不是语气词、口头禅、重录）：请模型核对是不是误删。only 传了就只看这些词 */
async function suspiciousCuts(video, only) {
  const src = video.edit && session.videos.get(video.edit.source_id);
  if (!src?.words?.length) return [];
  const items = analyze(src.words, src.duration, await loudGapsOf(src).catch(() => null)); // 成片已经做好了，这时点停止也不该算失败
  return contentCuts(src.words, only || video.edit.doc.cutWords, items)
    .map((r) => ({ start: round2(src.words[r[0]].s), end: round2(src.words[r[1]].e), text: textOf(src.words, r) }))
    .slice(0, 12);
}

const shotList = (project) => project.shots.map((s, i) => ({ index: i + 1, template: s.template, narration: s.narration }));

/** 实验模式代码成片复制进剪辑产物目录并附带代码快照 */
export async function registerCodeFilmOutput(videoPath, project) {
  return keepColor(await makeOutput('code', (dest) => {
    fs.copyFileSync(videoPath, dest);
    return { codefilm: project.id, codefilmSnapshot: structuredClone(project) };
  }));
}

/** 动画成片复制进剪辑产物目录，登记成普通视频；连同当时的项目内容一起存，之后才能退回这一版 */
export async function registerExplainerOutput(videoPath, project) {
  return keepColor(await makeOutput('anim', (dest) => {
    fs.copyFileSync(videoPath, dest);
    return { explainer: project.id, snapshot: structuredClone(project) };
  }));
}

const soundMissing = (p) => (soundNote(p) ? { sound_missing: `${soundNote(p)}请告诉用户` } : {});

/** 把"等用户挑风格"的卡片放到界面上 */
export function showExplainerDraft(project, previews) {
  fs.mkdirSync(EDIT_DIR, { recursive: true });
  const stamp = Date.now();
  setDraft({
    id: project.id, title: project.title, aspect: project.aspect, seconds: Math.round(project.estimate || project.seconds), theme: project.theme, voice: project.voice || 'female', sfx: project.sfx, bgm: project.bgm || 'auto',
    previews: previews.map(({ theme, path: from }) => {
      const name = `preview_${project.id}_${theme}.jpg`;
      fs.copyFileSync(from, path.join(EDIT_DIR, name));
      return { theme, name: THEMES[theme].split('：')[0], desc: THEMES[theme].split('：')[1], url: `/files/edit/${name}?t=${stamp}` };
    }),
    shots: project.shots.map((s) => ({ scene: getTemplate(s.template)?.name || s.template, narration: s.narration })),
  });
}

/** 把聊天里点名要改的几句写进镜头清单 */
function applyChanges(shots, changes) {
  for (const c of Array.isArray(changes) ? changes : []) {
    const shot = shots[Number(c?.index) - 1];
    if (!shot) throw new Error(`没有第 ${c?.index} 个镜头（一共 ${shots.length} 个）`);
    if (typeof c.narration !== 'string' || !c.narration.trim()) throw new Error(`第 ${c.index} 句口播不能为空`);
    shot.narration = c.narration.trim();
  }
  return shots;
}

/** 确认后生成（聊天里说"用暗夜风格"和点按钮都走这里）。成功后收起预览卡片 */
export async function confirmAndRegister(args, { onVideo = () => {}, ...opts }) {
  const draft = draftOf();
  if (draft?.id === args.project_id) {
    // 先记下用户的选择和改过的口播：万一中途失败，卡片上仍是改过的内容
    if (Object.hasOwn(THEMES, args.theme)) draft.theme = args.theme;
    if (['female', 'male'].includes(args.voice)) draft.voice = args.voice;
    if (Object.hasOwn(SFX_LEVELS, args.sfx)) draft.sfx = args.sfx;
    if (Object.hasOwn(BGM_OPTIONS, args.bgm)) draft.bgm = args.bgm;
    if (Array.isArray(args.narrations)) args.narrations.forEach((t, i) => { if (draft.shots[i] && typeof t === 'string' && t.trim()) draft.shots[i].narration = t.trim(); });
    applyChanges(draft.shots, args.changes);
    sessionChanged();
  } else if (args.changes?.length && !args.narrations) {
    // 界面上已经是另一条动画的卡片了：直接在这个项目的口播上改
    const project = loadProject(args.project_id);
    if (session.guest && !project.guest) throw new Error(`找不到动画项目 ${args.project_id}`);
    args = { ...args, narrations: applyChanges(project.shots, args.changes).map((s) => s.narration) };
  }
  // 用户在卡片上选过风格、音色、改过口播，却在聊天里说"开始吧"：没特别说的都以卡片上的为准
  const theme = args.theme || (draft?.id === args.project_id ? draft.theme : undefined);
  const voice = args.voice || (draft?.id === args.project_id ? draft.voice : undefined);
  const narrations = args.narrations || (draft?.id === args.project_id ? draft.shots.map((s) => s.narration) : undefined);
  const sfx = args.sfx || (draft?.id === args.project_id ? draft.sfx : undefined);
  const bgm = args.bgm || (draft?.id === args.project_id ? draft.bgm : undefined);
  const { project, videoPath } = await confirmExplainer({ ...args, theme, voice, narrations, sfx, bgm }, { session, ...opts });
  const video = await registerExplainerOutput(videoPath, project);
  onVideo(video); // 界面按钮触发的在这里定稿：没存下来时预览卡片还在，可以再点一次
  if (draftOf()?.id === project.id) setDraft(null);
  return { project, video };
}

export function createClipTools() {
  const status = (text) => broadcastTurn({ type: 'status', text });
  /** 剪完有卡片没放上：如实告诉 AI，不然它会以为都在 */
  const cardsOff = (video) => {
    const off = cardList(video).filter((c) => c.not_shown).map((c) => ({ title: c.title, reason: c.not_shown }));
    return off.length ? { cards_not_shown: off, cards_note: '这些动画卡片这次没有放上，请告诉用户；对应的话加回来后会自动恢复' } : {};
  };
  const listMedia = defineTool({
    name: 'list_media',
    description: '列出当前会话里所有可用的视频：用户上传的素材（sN）和已生成的产物（vN），含时长/分辨率/转写状态。',
    params: {},
    attributes: { readonly: true, noEffect: true },
    async exec() {
      return [...session.videos.values()].filter((v) => !hiddenFromGuest(v)).map((v) => ({
        id: v.id, kind: v.kind, name: v.name,
        duration: v.duration, width: v.width, height: v.height,
        hasAudio: v.hasAudio, status: v.status, ...(v.isImage ? { type: 'image' } : {}),
        transcript: v.words ? `${v.words.length} 词` : v.edit ? `由 ${v.edit.source_id} 剪成。再调剪辑：trim_speech(source_id=${v.edit.source_id})，会在当前成品上改` : '无',
        ...(recipeOf(v).inserts ? { visual_cards: session.final?.videoId === v.id ? cardList(v) : cardList(v).filter((c) => !c.not_shown).length } : {}),
        ...(v.explainer && v.snapshot ? { project_id: v.explainer, shots: shotList(v.snapshot) } : {}),
        ...(v.codefilm && v.codefilmSnapshot ? { codefilm_id: v.codefilm, title: v.codefilmSnapshot.title, bgm: v.codefilmSnapshot.bgm } : {}),
        ...(session.final?.videoId === v.id ? { current_final: true } : {}),
      }));
    },
  });

  const readTranscript = defineTool({
    name: 'read_transcript',
    description:
      '读取素材的词级文字稿。格式：每行若干个 `开始秒|词`，行尾 `‖结束秒` 是本行最后一个词的结束时间；' +
      '`—— 停顿 X.XXs（a → b）——` 表示 a 到 b 之间没有识别出文字。所有时间都是该素材原始时间轴上的秒数。' +
      '末尾如有「检测提示」，是本机算出来的疑似重录和有声停顿，供你决定删哪一遍。很长的素材一次给不完，按末尾提示用 start 接着读。',
    params: {
      source_id: { type: 'string', description: '素材 ID（如 s1）。不填则返回全部素材的文字稿', required: false },
      start: { type: 'number', description: '从第几秒开始读，只在接着读长素材时传', required: false },
    },
    attributes: { readonly: true, noEffect: true },
    async exec(args) {
      const ids = args.source_id ? [args.source_id] : [...session.videos.values()].filter((v) => v.kind === 'source' && !v.isImage && !hiddenFromGuest(v)).map((v) => v.id);
      if (!ids.length) return '当前没有已上传的素材';
      const parts = [];
      for (const id of ids) {
        const src = getVideo(id);
        if (!src.words?.length) { parts.push(packTranscript(src)); continue; }
        const { doc, baseId } = loadDraft(src);
        const page = pageOf(src, applyFixes(src.words, doc.fixes), Number(args.start) || 0, Math.max(4000, Math.floor(PAGE_CHARS / ids.length)));
        parts.push(page.text + detectionNotes(src, await loudGapsOf(src), page) + page.more
          + (baseId ? `\n【${src.id} 当前成品 ${baseId}${session.videos.get(baseId)?.edit?.by === 'user' ? '（用户手动改过，重剪时以它为基础）' : ''} 剪掉了】${describeCuts(src, doc) || '什么都没剪'}` : ''));
      }
      return parts.join('\n\n');
    },
  });

  const cutAndConcatTool = defineTool({
    name: 'cut_and_concat',
    description:
      '拼接工具：从一个或多个素材中挑出片段，按给定顺序拼成新视频。适合多素材拼接、调换顺序、只截取某几段；单条口播去废话请用 trim_speech。时间用素材原始时间轴的秒数。' +
      '每个切点自动加 30ms 音频淡化防爆音。切点尽量落在停顿（静音）区间内，词边界外留 0.05~0.1s 余量，避免切到字。' +
      '切点落在词中间时会自动吸附到最近的词边界。' +
      '返回新视频的 ID（vN），后续加字幕/调色/定稿都用这个 ID；removed 列出实际被删掉的文字（带原始时间）。',
    params: {
      segments: {
        type: 'array',
        description: '要保留的片段列表，按成片顺序排列',
        items: {
          type: 'object',
          properties: {
            source_id: { type: 'string', description: '素材 ID，如 s1' },
            start: { type: 'number', description: '片段开始（秒，原始时间轴）' },
            end: { type: 'number', description: '片段结束（秒，原始时间轴）' },
          },
        },
      },
      pace: { type: 'string', description: '句子之间留的气口：tight 紧凑、natural 自然、relaxed 舒缓。不传就用自然；在成片上再剪时沿用它原来的', enum: Object.keys(PACES), required: false },
    },
    async exec(args) {
      const { video, removed, warnings } = await cutSegments(args.segments, { pace: args.pace });
      const suspicious = await suspiciousCuts(video);
      return {
        video_id: video.id, duration: video.duration, segments: video.map.length, url: video.url, removed, ...cardsOff(video),
        ...(warnings.length ? { warnings } : {}),
        ...(suspicious.length ? { check_content: suspicious, check_note: 'check_content 是被删掉的正文（不是语气词也不是重录）。若不是有意删的，把它们加回 segments 再剪一次；有意删的不用管' } : {}),
      };
    },
  });

  const trimSpeechTool = defineTool({
    name: 'trim_speech',
    description:
      '剪口播的首选工具：只说要删什么，没提到的内容全部保留。第一次剪废话、停顿、重录用它；已经有成品后再调整（更紧凑、再删一句、把某句加回来）也用它——' +
      '会在当前成品上改，用户手动改过的剪辑、字幕、调色、动画卡片都自动保留。删除范围按整词对齐，不会切到半个字。返回新视频 ID 和当前一共剪掉的内容。',
    params: {
      source_id: { type: 'string', description: '原始素材 ID（如 s1），不是成片 ID' },
      clean: { type: 'boolean', description: '去废话时传 true：自动删掉夹在句子里的"嗯、呃"。单独一声的"嗯"、口头禅、口误重录要自己判断后写进 cut', required: false, default: false },
      max_pause: { type: 'number', description: '超过这个秒数的停顿压成短气口。一般 0.7，要求紧凑时 0.3–0.4，嫌太赶就调大，之前自动压掉的会放回来；不想动停顿就不传', required: false },
      pace: { type: 'string', description: '气口档位：tight 紧凑、natural 自然、relaxed 舒缓。不传则保持原来的', enum: Object.keys(PACES), required: false },
      cut: { type: 'array', description: '要删掉的内容范围（原始时间轴秒数，从第一个要删的词开始到最后一个要删的词结束）', required: false, items: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' }, text: { type: 'string', description: '这段范围的原文，照抄文字稿，用来核对时间有没有写错' } }, required: ['start', 'end', 'text'] } },
      restore: { type: 'array', description: '之前删掉、现在要加回来的范围（原始时间轴秒数）', required: false, items: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' }, text: { type: 'string', description: '这段范围的原文，照抄文字稿，用来核对时间有没有写错' } }, required: ['start', 'end', 'text'] } },
    },
    async exec(args) {
      const asked = Array.isArray(args.cut) && args.cut.length;
      for (const r of [...(args.cut || []), ...(args.restore || [])]) if (typeof r?.text !== 'string') throw new Error('cut / restore 的每一条都要带 text：照抄这段范围的原文');
      const r = await trimSource(getVideo(args.source_id), { clean: args.clean === true, cut: args.cut, restore: args.restore, maxPause: args.max_pause, pace: args.pace }, { onStatus: status });
      status('');
      const suspicious = asked ? await suspiciousCuts(r.video, r.added) : [];
      return {
        video_id: r.video.id, duration: r.video.duration, duration_before: r.before, url: r.video.url, removed: r.removed || '没有删掉任何内容', ...cardsOff(r.video),
        ...(asked && suspicious.length ? { check_content: suspicious, check_note: 'check_content 是这次删掉的正文（不是语气词，或者和后一遍数字、意思不同）。逐条核对：不是有意删的，用 restore 加回来（start/end/text 照抄）；是用户要求删的就不用管' } : {}),
        ...(r.unchanged ? { note: '和当前成品一样，没有可改的地方' } : {}),
        ...(r.warnings.length ? { warnings: r.warnings } : {}),
      };
    },
  });

  const burnSubtitles = defineTool({
    name: 'burn_subtitles',
    description:
      '把字幕烧进视频画面（基于词级转写自动分条，短句居中下方）。video_id 可以是剪辑产物 vN（字幕自动对齐剪后时间轴），' +
      '也可以是原始素材 sN。已经有字幕的在原来的基础上改，不会叠两层：只传用户这次要改的，没传的（样式、高亮词、字号…）保持不变。用户没提样式就不传 style。返回带字幕的新视频 ID。',
    params: {
      video_id: { type: 'string', description: '要加字幕的视频 ID' },
      style: { type: 'string', description: `样式：${Object.entries(SUBTITLE_STYLES).map(([k, s]) => `${k}=${s.name}（${s.desc}）`).join('；')}`, enum: Object.keys(SUBTITLE_STYLES), required: false },
      keywords: { type: 'array', description: '要高亮的重点词，照抄口播里的原词（2–6 字，3–10 个）。style=pop 时应该给', items: { type: 'string' }, required: false },
      font_size: { type: 'number', description: '字号（像素），不传用样式默认的', required: false },
      color: { type: 'string', description: '字幕颜色，如 #FFFFFF、#FFD700，不传用样式默认的', required: false },
      y_ratio: { type: 'number', description: '字幕垂直位置（0~1，0.85 表示画面高度 85% 处）', required: false },
      max_chars: { type: 'number', description: '每条字幕最多字符数（中文按字算）', required: false },
      uppercase: { type: 'boolean', description: '英文是否转大写，默认转', required: false },
    },
    async exec(args) {
      const target = getVideo(args.video_id);
      const { used, unknown } = checkKeywords(args.keywords?.length ? spokenWords(target) : [], args.keywords);
      // 只改字号、颜色时别的都不动；换了样式就用新样式的默认字号颜色，要高亮的词是内容，跟着保留
      const old = recipeOf(target).subtitle || {};
      const newWords = args.keywords && (used.length || !args.keywords.length); // 给的词口播里一个都没有时，原来的高亮词不动
      const keep = args.style ? switchStyle(old, args.style) : old;
      const given = { preset: args.style, keywords: newWords ? used : undefined, spare_keywords: newWords ? null : undefined, font_size: args.font_size, color: args.color, y_ratio: args.y_ratio, max_chars: args.max_chars, uppercase: args.uppercase };
      const { video, chunks } = await addSubtitles(target, Object.fromEntries(Object.entries({ ...keep, ...Object.fromEntries(Object.entries(given).filter(([k, v]) => v !== undefined && (v !== null || k === 'spare_keywords'))) }).filter(([, v]) => v !== undefined && v !== null)), status);
      status('');
      syncDraft(video);
      return { video_id: video.id, subtitle_chunks: chunks, url: video.url, ...cardsOff(video), ...(unknown.length ? { warnings: [`这些词口播里没有原样出现，没有高亮：${unknown.join('、')}`] } : {}) };
    },
  });

  const colorGradeTool = defineTool({
    name: 'color_grade',
    description:
      '给视频调色。预设：warm_cinematic（暖色电影感）、neutral_punch（通透增饱和）、bw_film（黑白胶片）、cool_teal（冷调青橙）。' +
      '也可以用 custom_filter 传自定义 ffmpeg 滤镜链（如 "eq=contrast=1.2"）。已经调过色的视频再调，是从没调色的画面重新调，不叠加：要在原效果上微调，用 custom_filter 写出完整效果。已有的字幕、动画卡片会保留。返回调色后的新视频 ID。',
    params: {
      video_id: { type: 'string', description: '要调色的视频 ID' },
      preset: { type: 'string', description: '调色预设，不传默认 warm_cinematic', enum: Object.keys(COLOR_PRESETS), required: false, default: 'warm_cinematic' },
      custom_filter: { type: 'string', description: '自定义 ffmpeg -vf 滤镜链（与 preset 二选一）', required: false },
    },
    async exec(args) {
      const { video, filter } = await applyColor(getVideo(args.video_id), { preset: args.preset, custom_filter: args.custom_filter });
      syncDraft(video);
      return { video_id: video.id, filter, url: video.url };
    },
  });

  const setFinal = defineTool({
    name: 'set_final',
    description: '把某个视频定为最终成品，网页上会立刻展示给用户预览和下载。所有剪辑步骤完成后必须调用一次。',
    params: {
      video_id: { type: 'string', description: '定稿视频的 ID（vN）' },
    },
    async exec(args) {
      const v = getVideo(args.video_id);
      const final = commitVersion(v);
      return { ok: true, url: final.url, duration: v.duration };
    },
  });

  // ---------- 口播里插动画卡片 ----------
  /** 卡片清单：给 AI 看，也用来核对改的是哪一张 */
  const cardList = (video) => {
    const items = recipeOf(video).inserts?.items || [];
    return items.map((c, i) => {
      const at = video.cards?.find((x) => x.id === c.id);
      const skip = video.cards_skipped?.find((x) => x.id === c.id);
      return { index: i + 1, template: c.template, layout: c.layout, title: cardTitle(c), spoken: cardText(c).slice(0, 40), ...(at ? { start: round2(at.start), end: round2(at.end) } : { not_shown: skip?.reason || placeInserts(video, items).skipped.find((x) => x.item.id === c.id)?.reason || '没有放上' }) };
    });
  };
  const needRenderer = () => { if (!hasFrameRenderer()) throw new Error(NO_RENDERER); };
  const needPicture = (v) => { if (!v.width || !v.height) throw new Error('只有声音没有画面，不能加动画卡片'); };
  const sortCards = (items) => [...items].sort((a, b) => (a.source_id === b.source_id ? a.word_a - b.word_a : 0));
  /** 在成片的口播里按原文找一段话，返回首尾两个词 */
  const findSpoken = (words, text) => {
    // 去掉标点和空格再比；数字里的小数点是内容，要留着：35% 不是 3.5%
    const digit = (c) => /\d/.test(c || '');
    const norm = (t) => { const c = String(t).toLowerCase().split(''); return c.flatMap((ch, i) => (/[\s，。！？；：、,.!?;:…“”"'（）()]/.test(ch) && !(ch === '.' && digit(c[i - 1]) && digit(c[i + 1])) ? [] : [[ch, i]])); };
    const want = norm(text).map(([ch]) => ch).join('');
    if (!want) throw new Error('text 不能为空：照抄这张卡片对应的那句口播原文');
    const owner = words.flatMap((w, i) => Array(w.w.length).fill(i));
    const chars = norm(words.map((w) => w.w).join(''));
    const all = chars.map(([ch]) => ch).join('');
    const at = chars.map(([, i]) => owner[i]);
    // 整个数字对上才算：要找 35 时，135、35.8 都不是
    const whole = (k) => {
      const end = k + want.length;
      return !(digit(want[0]) && /[\d.]/.test(all[k - 1] || '')) && !(digit(want.at(-1)) && (digit(all[end]) || (all[end] === '.' && digit(all[end + 1]))));
    };
    let hit = all.indexOf(want);
    while (hit >= 0 && !whole(hit)) hit = all.indexOf(want, hit + 1);
    if (hit < 0) throw new Error(`当前成片里找不到「${text}」这句话，请照抄口播原文（剪掉的内容不能配卡片）`);
    // 跨过剪辑接口（两段素材，或前后调过顺序）时只取前半句，一张卡片只能跟着一段连续的话
    const a = words[at[hit]];
    let end = at[hit + want.length - 1];
    while (words[end].source_id !== a.source_id || words[end].i < a.i) end--;
    return [a, words[end]];
  };

  const addVisuals = defineTool({
    name: 'add_visuals',
    description:
      '给口播视频自动插动画卡片（网感口播）：说到数字、要点、步骤、对比、结论时，画面切成动画卡片，说话人缩成圆角小窗；用户导入过图片时也会在说到的地方展示。' +
      '自动挑位置、填内容，画面上的数字只用口播里说过的。用户说"加动画""加点画面""做得更有网感""配图"时用。先剪好再加；video_id 传成片或素材。' +
      '已经有卡片时会整套重新设计；只想改其中一张用 edit_visual。字幕、调色会保留。返回新视频 ID、卡片清单和适合字幕高亮的 keywords。',
    params: {
      video_id: { type: 'string', description: '要加卡片的视频 ID' },
      instruction: { type: 'string', description: '用户对卡片的具体要求（原话），没有就不传', required: false },
      count: { type: 'number', description: '用户指定了张数才传', required: false },
      theme: { type: 'string', description: `配色主题，不传按内容自动选：${Object.entries(THEMES).map(([k, v]) => `${k}=${v.split('：')[0]}`).join('，')}`, enum: Object.keys(THEMES), required: false },
      sfx: { type: 'string', description: '卡片出现时的音效：auto、subtle（默认，轻）、off', enum: Object.keys(SFX_LEVELS), required: false, default: 'subtle' },
    },
    async exec(args) {
      needRenderer();
      const target = getVideo(args.video_id);
      needPicture(target);
      status('挑适合配动画的句子…');
      const plan = await planInserts(target, { instruction: String(args.instruction || '').slice(0, 1000), theme: args.theme, count: args.count, images: availableImages(session) });
      status('检查卡片排版…');
      const { ok, dropped } = await fitCards(target, plan.cards, plan.theme);
      if (!ok.length) throw new Error('设计的卡片排版都放不下，换个说法或指定更简单的画面再试');
      const plan2 = placeInserts(target, ok);
      if (!plan2.placed.length) throw new Error(`设计的卡片都放不上：${plan2.skipped[0].reason}。原来的视频没有动`);
      const video = await setInserts(target, { theme: plan.theme, sfx: Object.hasOwn(SFX_LEVELS, args.sfx) ? args.sfx : 'subtle', items: ok }, { onStatus: status });
      syncDraft(video);
      status('');
      const notes = [...plan.notes, ...dropped.map((c) => `「${cardTitle(c)}」文字太多放不下，已去掉`)];
      return { video_id: video.id, duration: video.duration, url: video.url, theme: plan.theme, cards: cardList(video), keywords: checkKeywords(spokenWords(video), plan.keywords).used, ...(notes.length ? { notes: notes.slice(0, 8) } : {}) };
    },
  });

  const editVisual = defineTool({
    name: 'edit_visual',
    description:
      '改口播里的动画卡片：action=change 改某一张（换内容、换模板、换布局、换到另一句）；add 在某句话上加一张；remove 删一张，传 index；用户要全部删掉时传 all=true；' +
      'restyle 只换整套的主题或音效。只重画改动的那张。返回新视频 ID 和最新卡片清单。',
    params: {
      video_id: { type: 'string', description: '当前成片 ID' },
      action: { type: 'string', enum: ['change', 'add', 'remove', 'restyle'] },
      index: { type: 'number', description: '第几张卡片（清单里的 index，从 1 开始）。change 必传', required: false },
      all: { type: 'boolean', description: '只和 remove 一起用：用户明确要把卡片全部删掉时传 true', required: false },
      text: { type: 'string', description: '卡片对应的口播原文，照抄。add 必传；change 时传了表示挪到这句话上', required: false },
      template: { type: 'string', description: '画面模板', enum: TEMPLATES.map((t) => t.id).filter((id) => !CARD_BANNED.includes(id)), required: false },
      params: { type: 'object', description: '画面内容，只传要改的字段；不传会按口播自动填', required: false },
      layout: { type: 'string', description: `布局：${Object.entries(LAYOUTS).map(([k, v]) => `${k}=${v}`).join('，')}`, enum: Object.keys(LAYOUTS), required: false },
      theme: { type: 'string', description: '整套换主题', enum: Object.keys(THEMES), required: false },
      sfx: { type: 'string', description: '整套换音效', enum: Object.keys(SFX_LEVELS), required: false },
    },
    async exec(args) {
      needRenderer();
      const target = getVideo(args.video_id);
      needPicture(target);
      const cur = recipeOf(target).inserts || { theme: 'clean', sfx: 'subtle', items: [] };
      const next = { ...cur, items: [...cur.items] };
      if (Object.hasOwn(THEMES, args.theme)) next.theme = args.theme;
      if (Object.hasOwn(SFX_LEVELS, args.sfx)) next.sfx = args.sfx;
      const at = args.index === undefined || args.index === null || !['change', 'remove'].includes(args.action) ? -1 : Number(args.index) - 1; // 加卡片、换整套用不到 index
      if ((at !== -1 || (args.index === 0 && ['change', 'remove'].includes(args.action))) && !cur.items[at]) throw new Error(cur.items.length ? `没有第 ${args.index} 张卡片（一共 ${cur.items.length} 张）` : '这条视频还没有动画卡片，先用 add_visuals');
      const notes = [];
      if (args.action === 'remove') {
        if (!cur.items.length) throw new Error('这条视频没有动画卡片');
        if (at === -1 && args.all !== true) throw new Error('要删哪一张？传 index；全部删掉传 all=true');
        next.items = at === -1 ? [] : cur.items.filter((_, i) => i !== at);
      } else if (args.action === 'change' || args.action === 'add') {
        const old = args.action === 'change' ? cur.items[at] : null;
        if (args.action === 'change' && !old) throw new Error('要改哪一张？传 index');
        if (args.action === 'add' && !args.text) throw new Error('add 要传 text：照抄这张卡片对应的口播原文');
        const words = spokenWords(target);
        const anchor = args.text ? anchorOf(...findSpoken(words, args.text)) : null;
        const card = { ...(old || { id: newCardId(), layout: 'pip' }), ...anchor };
        if (Object.hasOwn(LAYOUTS, args.layout)) card.layout = args.layout;
        const template = args.template || old?.template || 'keyword';
        const images = availableImages(session);
        const spoken = cardText(card);
        const given = args.params && typeof args.params === 'object' && Object.keys(args.params).length ? args.params : null;
        if (given) {
          // 用户点名要的内容（包括数字）以用户说的为准
          const params = checkCard(template, { ...(template === old?.template ? old.params : {}), ...given }, { source: `${joinTokens(words.map((w) => w.w))}\n${JSON.stringify(given)}\n${JSON.stringify(old?.params || {})}`, images, label: '这张卡片', notes });
          // 这次点名给的数字以用户说的为准，没提到的旧数字仍要和口播对得上
          const said = numbersIn(JSON.stringify(given));
          for (const k of ['facts', 'near']) if (anchor) delete card[k]; else if (card[k]) card[k] = card[k].filter((n) => !said.has(n));
          if (!params) throw new Error(`${notes.join('；')}。这个模板的内容格式：\n${catalogText({ withImages: images.length > 0, only: template })}`);
          Object.assign(card, { template, params });
        } else if (!old || template !== old.template || anchor) {
          status('设计这张卡片的画面…');
          const r = await fillShotParams({ narration: spoken, template, images, sourceText: joinTokens(words.map((w) => w.w)) });
          notes.push(...r.fixes);
          const params = checkCard(template, r.params, { source: joinTokens(words.map((w) => w.w)), images, label: '这张卡片', notes });
          delete card.facts;
          delete card.near;
          if (!params) throw new Error(`${notes.join('；')}。可以用 params 直接给出画面内容`);
          Object.assign(card, { template, params });
        }
        const { ok } = await fitCards(target, [card], next.theme);
        if (!ok.length) throw new Error('这张卡片的文字放不下，精简一点或换个模板');
        if (ok[0].layout !== card.layout) notes.push('小窗布局放不下这么多字，已改成整屏卡片');
        if (old) next.items[at] = ok[0];
        else next.items = sortCards([...next.items, ok[0]]);
        const miss = placeInserts(target, next.items).skipped.find((x) => x.item.id === ok[0].id);
        if (miss) throw new Error(`这张卡片放不上：${miss.reason}。换一句话再试，原来的视频没有动`);
      } else if (!cur.items.length) throw new Error('这条视频还没有动画卡片，先用 add_visuals');
      const video = await setInserts(target, next, { onStatus: status });
      syncDraft(video);
      status('');
      return { video_id: video.id, duration: video.duration, url: video.url, cards: cardList(video), ...(notes.length ? { notes } : {}) };
    },
  });

  // ---------- 动画讲解视频（第 2 版） ----------

  const createExplainerTool = defineTool({
    name: 'create_explainer',
    description:
      '从一句需求做动画讲解视频（不需要用户拍素材）：自动写口播稿、选动画模板，先给用户看 4 套风格的预览图和口播稿，等用户选定后才配音、渲染。' +
      '适合"给 XX 做一条介绍视频""用动画讲清楚 XX"。默认返回 status=waiting_for_user，表示还没有成片，这一轮到此为止，不要定稿；' +
      '只有用户明确说"直接出片""不用看预览"时才传 direct=true，此时返回视频 ID、镜头清单和质检结果。' +
      `可用动画模板：${TEMPLATES.map((t) => `${t.id}（${t.name}）`).join('、')}。`,
    params: {
      brief: { type: 'string', description: '视频要讲什么：用户原话 + 对话里已知的关键信息（产品名、卖点、受众、数据），越具体越好' },
      seconds: { type: 'number', description: '目标时长（秒），10–180，默认 30', required: false, default: 30 },
      aspect: { type: 'string', description: '画幅：9:16 竖屏（默认）或 16:9 横屏', enum: ['9:16', '16:9'], required: false, default: '9:16' },
      theme: { type: 'string', description: `配色主题，不传则按内容自动选：${Object.entries(THEMES).map(([k, v]) => `${k}=${v.split('：')[0]}`).join('，')}`, enum: Object.keys(THEMES), required: false },
      voice: { type: 'string', description: '配音音色：female（默认）或 male', enum: ['female', 'male'], required: false, default: 'female' },
      sfx: { type: 'string', description: '动画音效：auto 正常（默认）、subtle 轻一点、off 关闭', enum: Object.keys(SFX_LEVELS), required: false, default: 'auto' },
      bgm: { type: 'string', description: `背景音乐（自动避让人声）：${Object.entries(BGM_OPTIONS).map(([k, v]) => `${k}=${v}`).join('，')}，默认 auto`, enum: Object.keys(BGM_OPTIONS), required: false, default: 'auto' },
      direct: { type: 'boolean', description: '用户明确要求不看预览直接出片时传 true', required: false, default: false },
    },
    async exec(args, ctx) {
      if (!args.brief || !String(args.brief).trim()) throw new Error('brief 不能为空：说明视频要讲什么');
      const { project, videoPath, previews } = await createExplainer(args, { session, onStatus: status, signal: ctx?.signal });
      if (previews) {
        showExplainerDraft(project, previews);
        status('');
        return {
          status: 'waiting_for_user', project_id: project.id, title: project.title, theme: project.theme, estimated_seconds: draftOf().seconds, shots: shotList(project), fixes: project.fixes.slice(0, 6),
          next: '还没有成片。预览图和口播稿已显示给用户，用一两句话请用户在卡片上选风格（也可以改口播），然后结束这一轮；不要调用 set_final，也不要自己确认',
        };
      }
      const v = await registerExplainerOutput(videoPath, project);
      status('');
      return { video_id: v.id, url: v.url, ...summarize(project) };
    },
  });

  const confirmExplainerTool = defineTool({
    name: 'confirm_explainer',
    description: '用户在聊天里明确选定了风格或明确说可以开始（如"就用暗夜的""第二个""开始生成吧"）之后，按选定的风格配音、渲染、质检，约 1–2 分钟。用户没表态时不要调用。',
    params: {
      project_id: { type: 'string', description: 'create_explainer 返回的 project_id' },
      theme: { type: 'string', description: `用户在聊天里点名的风格；没点名（比如只说"开始吧"）就不传，会用卡片上选中的那个。${Object.entries(THEMES).map(([k, v]) => `${k}=${v.split('：')[0]}`).join('，')}（预览卡片也按这个顺序排）`, enum: Object.keys(THEMES), required: false },
      changes: { type: 'array', description: '用户在聊天里要求改的口播，只列要改的镜头；没要求就不传（用户在卡片上改的会自动生效）', items: { type: 'object', properties: { index: { type: 'number', description: '镜头序号，从 1 开始' }, narration: { type: 'string', description: '这一句新的完整口播' } }, required: ['index', 'narration'] }, required: false },
      voice: { type: 'string', description: '配音音色，用户提到才传', enum: ['female', 'male'], required: false },
      sfx: { type: 'string', description: '音效：auto / subtle / off，用户提到才传', enum: Object.keys(SFX_LEVELS), required: false },
      bgm: { type: 'string', description: '背景音乐：auto / warm / tech / corporate / upbeat / off，用户提到才传', enum: Object.keys(BGM_OPTIONS), required: false },
    },
    async exec(args, ctx) {
      const { project, video } = await confirmAndRegister(args, { onStatus: status, signal: ctx?.signal });
      status('');
      return { video_id: video.id, url: video.url, ...summarize(project) };
    },
  });

  const editExplainerTool = defineTool({
    name: 'edit_explainer',
    description:
      '修改已生成的动画视频：改某个镜头的口播 / 模板 / 画面文字，或整片换主题、换音色、调音效。只重做受影响的配音和镜头。' +
      '镜头序号用 create_explainer 返回的 index（从 1 开始）。改模板时可以不传 params，会自动按口播重新设计画面。' +
      '改一个镜头只重画那一个，换主题才会整片重画。要改多处时一次只调一个，不要并行调用。',
    params: {
      project_id: { type: 'string', description: 'create_explainer 返回的 project_id' },
      shot_index: { type: 'number', description: '要改的镜头序号（从 1 开始）；只换主题/音色时不传', required: false },
      narration: { type: 'string', description: '新的口播（这一句）', required: false },
      template: { type: 'string', description: '换成哪个模板', enum: TEMPLATES.map((t) => t.id), required: false },
      params: { type: 'object', description: '画面参数（只传要改的字段即可；换模板时需传完整参数或不传）', required: false },
      theme: { type: 'string', description: '整片换主题', enum: Object.keys(THEMES), required: false },
      voice: { type: 'string', description: '整片换音色', enum: ['female', 'male'], required: false },
      sfx: { type: 'string', description: '音效：auto 正常、subtle 轻一点、off 关闭', enum: Object.keys(SFX_LEVELS), required: false },
      bgm: { type: 'string', description: '背景音乐：auto / warm / tech / corporate / upbeat / off', enum: Object.keys(BGM_OPTIONS), required: false },
    },
    async exec(args, ctx) {
      const { project, video: v } = await editExplainer(args, { session, onStatus: status, signal: ctx?.signal, finish: (r) => registerExplainerOutput(r.videoPath, r.project) });
      status('');
      return { video_id: v.id, url: v.url, ...summarize(project) };
    },
  });

  const createCodeFilmTool = defineTool({
    name: 'create_code_film',
    description:
      '【实验模式·代码成片】由 AI 自由编写 HTML/Canvas 动效代码并在沙箱里逐帧渲染成 MP4（同时生成可离线打开的源码网页）。' +
      '只在用户开启「实验模式」或明确要求"用实验模式/代码成片/自由写动画代码"时调用；普通动画视频请继续用 create_explainer。',
    params: {
      brief: { type: 'string', description: '想做什么样的动态图形/代码动画（主题、视觉风格、关键信息）' },
      seconds: { type: 'number', description: '目标时长（秒），5–30，默认 12', required: false, default: 12 },
      aspect: { type: 'string', description: '画幅：9:16 竖屏（默认）或 16:9 横屏', enum: ['9:16', '16:9'], required: false, default: '9:16' },
      bgm: { type: 'string', description: '背景音乐：auto / warm / tech / corporate / upbeat / off，默认 auto', enum: Object.keys(BGM_OPTIONS), required: false, default: 'auto' },
      voice: { type: 'string', description: '有旁白时的配音音色：female 或 male', enum: ['female', 'male'], required: false, default: 'female' },
      with_narration: { type: 'boolean', description: '是否配旁白，默认 true；用户要纯视觉无旁白时传 false', required: false, default: true },
    },
    async exec(args, ctx) {
      const { project, videoPath } = await createCodeFilm(args, { session, onStatus: status, signal: ctx?.signal });
      const v = await registerCodeFilmOutput(videoPath, project);
      status('');
      return {
        video_id: v.id, url: v.url, codefilm_id: project.id, title: project.title, duration: project.duration,
        bgm: project.bgm, ...soundMissing(project), has_narration: !!project.narration, retries: project.retries,
      };
    },
  });

  const editCodeFilmTool = defineTool({
    name: 'edit_code_film',
    description: '修改已生成的「实验模式·代码成片」：按用户自然语言修改动画代码、配色、节奏、文字，或更换背景音乐/配音音色。',
    params: {
      project_id: { type: 'string', description: 'create_code_film 返回的 codefilm_id' },
      instruction: { type: 'string', description: '用户对画面、动效或文案的具体修改要求；只换配乐或音色时可不传', required: false },
      bgm: { type: 'string', description: '更换背景音乐', enum: Object.keys(BGM_OPTIONS), required: false },
      voice: { type: 'string', description: '更换配音音色', enum: ['female', 'male'], required: false },
    },
    async exec(args, ctx) {
      const { project, video: v } = await editCodeFilm(args, { session, onStatus: status, signal: ctx?.signal, finish: (r) => registerCodeFilmOutput(r.videoPath, r.project) });
      status('');
      return { video_id: v.id, url: v.url, codefilm_id: project.id, title: project.title, duration: project.duration, bgm: project.bgm, ...soundMissing(project) };
    },
  });

  return [listMedia, readTranscript, cutAndConcatTool, trimSpeechTool, burnSubtitles, colorGradeTool, addVisuals, editVisual, setFinal, createExplainerTool, confirmExplainerTool, editExplainerTool, createCodeFilmTool, editCodeFilmTool];
}
