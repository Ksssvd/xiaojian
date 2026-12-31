// 动画视频生成流水线：流程写死在代码里（写稿/分镜 → 配音 → 排时间轴 → 渲染 → 质检），
// 每一步完成就落盘；中途失败或重启后再跑，已完成的步骤不重做。
// 写完分镜先停下来出 4 套风格的预览图，用户选定（confirmExplainer）之后才配音和渲染。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { planStoryboard, fillShotParams, CHARS_PER_SEC } from './storyboard.js';
import { checkParams, cleanNarration, fallbackShot } from './validate.js';
import { synthesizeAll, voiceStamp, VOICES } from './tts.js';
import { layoutShots, mixNarration } from './timeline.js';
import { renderProject, renderThemePreviews, hasFrameRenderer, NO_RENDERER } from './render.js';
import { SFX_LEVELS } from './sfx.js';
import { BGM_OPTIONS, soundNote } from './bgm.js';
import { checkVideo, sampleTimes } from './qa.js';
import { newProjectId, saveProject, loadProject, projectDir } from './project.js';
import { outside } from '../state.js';
import { addCost as spend } from './cost.js';
import { probe } from '../media.js';
import { throwIfStopped } from '../task.js';
import { THEMES, getTemplate } from '../../web/explainer/catalog.js';

const IMAGE_EXTS = /\.(png|jpe?g|webp|gif|heic)$/i;

// 同一个项目同一时间只允许一个任务（Agent 可能并行调用多次 edit_explainer，实测会互相覆盖临时文件）
const locks = new Map();
export function withProjectLock(pid, fn) {
  const prev = locks.get(pid) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(pid, tail);
  tail.then(() => { if (locks.get(pid) === tail) locks.delete(pid); });
  return run;
}

/** 会话里用户导入的图片素材（给分镜用） */
export function availableImages(session) {
  return [...session.videos.values()]
    .filter((v) => v.kind === 'source' && !(session.guest && outside(v)) && IMAGE_EXTS.test(v.path || v.name))
    .map((v) => ({ id: v.id, name: v.name }));
}

const addCost = (p, kind, yuan) => spend(projectDir(p.id), p, kind, yuan);

export const MIN_SECONDS = 10;
export const MAX_SECONDS = 180;

/** 新建：写稿 + 分镜，出风格预览图后停下；args.direct 为真时不停，直接跑完。返回 { project, previews } 或 { project, videoPath } */
export async function createExplainer(args, { session, onStatus = () => {}, signal } = {}) {
  if (!hasFrameRenderer()) throw new Error(NO_RENDERER);
  const rawSeconds = Number(args.seconds);
  const hasExplicitSeconds = args.seconds !== undefined && args.seconds !== null && Number.isFinite(rawSeconds);
  const seconds = hasExplicitSeconds ? Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, rawSeconds)) : 30;
  const durationNote = hasExplicitSeconds && rawSeconds !== seconds
    ? `目标时长 ${rawSeconds} 秒超出支持范围（${MIN_SECONDS}–${MAX_SECONDS} 秒），已调整为 ${seconds} 秒`
    : null;
  const aspect = args.aspect === '16:9' ? '16:9' : '9:16';
  const theme = THEMES[args.theme] ? args.theme : undefined;
  const images = availableImages(session);
  onStatus('写口播稿和分镜…');
  const plan = await planStoryboard({ brief: String(args.brief || '').slice(0, 2000), seconds, aspect, images, theme, signal });
  const project = {
    id: newProjectId(),
    brief: args.brief,
    seconds,
    aspect,
    theme: plan.storyboard.theme,
    voice: args.voice === 'male' ? 'male' : 'female',
    captions: args.captions !== false,
    sfx: Object.hasOwn(SFX_LEVELS, args.sfx) ? args.sfx : 'auto',
    bgm: Object.hasOwn(BGM_OPTIONS, args.bgm) ? args.bgm : 'auto',
    title: plan.storyboard.title,
    shots: plan.storyboard.shots.map((s, i) => ({ id: `s${i + 1}`, ...s })),
    fixes: durationNote ? [durationNote, ...plan.fixes] : plan.fixes,
    status: args.direct === true ? 'draft' : 'preview',
    createdAt: new Date().toISOString(),
  };
  addCost(project, 'llm', plan.calls.reduce((n, c) => n + (c.cost || 0), 0));
  saveProject(project);
  if (args.direct === true) return runPipeline(project, { onStatus, signal });
  onStatus('画 4 套风格的预览图…');
  return { project, previews: await makePreviews(project) };
}

/** 画面信息最满的镜头：用它做风格预览，比只有一个标题的开场更能看出差别 */
function richestShot(shots) {
  const weight = (v) => (Array.isArray(v) ? v.reduce((n, x) => n + 2 + weight(x), 0) : v && typeof v === 'object' ? Object.values(v).reduce((n, x) => n + weight(x), 0) : 1);
  let best = 0;
  shots.forEach((s, i) => { if (weight(s.params) > weight(shots[best].params)) best = i; });
  return best;
}

/** 每套主题一张预览图 → [{ theme, path }]。此时还没有配音，时间轴按字数估算 */
async function makePreviews(project) {
  const shots = layoutShots(project.shots.map((s) => ({ ...s, audioDur: [...s.narration].length / CHARS_PER_SEC })));
  project.estimate = shots[shots.length - 1].end;
  saveProject(project);
  const at = richestShot(shots);
  const dir = projectDir(project.id);
  const items = await renderThemePreviews({ ...project, shots }, sampleTimes(shots)[at], Object.keys(THEMES), (t) => path.join(dir, `preview_${t}.jpg`));
  return items.map(({ theme, outPath }) => ({ theme, path: outPath }));
}

/** 用户选好风格（也可以顺手改口播）→ 配音、渲染、质检。narrations: 按镜头顺序的口播数组，没改的镜头照旧 */
export function confirmExplainer(args, opts = {}) {
  return withProjectLock(String(args.project_id), () => confirmExplainerNow(args, opts));
}

async function confirmExplainerNow(args, { session, onStatus = () => {}, signal } = {}) {
  if (!hasFrameRenderer()) throw new Error(NO_RENDERER);
  const project = loadProject(args.project_id);
  const look = () => JSON.stringify([project.theme, project.sfx, project.bgm, project.voice, project.shots.map((s) => [s.narration, s.params, s.template])]);
  const before = look();
  // 做完了、也已经交到用户手里才拦；刚做完还没登记就被停下的，直接拿现成的交付
  if (project.status === 'checked' && [...session.videos.values()].some((v) => v.explainer === project.id)) throw Object.assign(new Error('这条动画已经生成过了，要换风格或改内容请用修改功能'), { status: 409, code: 'already_confirmed' });
  if (args.theme !== undefined) {
    if (!Object.hasOwn(THEMES, args.theme)) throw Object.assign(new Error(`没有「${args.theme}」这个主题，可选：${Object.keys(THEMES).join('、')}`), { status: 400, code: 'bad_theme' });
    project.theme = args.theme;
  }
  if (Object.hasOwn(SFX_LEVELS, args.sfx)) project.sfx = args.sfx;
  if (Object.hasOwn(BGM_OPTIONS, args.bgm)) project.bgm = args.bgm;
  setVoice(project, args.voice);
  const list = Array.isArray(args.narrations) ? args.narrations : [];
  const changed = [];
  list.slice(0, project.shots.length).forEach((t, i) => {
    if (typeof t !== 'string' || t.trim() === project.shots[i].narration) return;
    const cleaned = cleanNarration(t);
    if (!cleaned) throw Object.assign(new Error(`第 ${i + 1} 句口播不能为空`), { status: 400, code: 'empty_narration' });
    if ([...cleaned].length > 120) throw Object.assign(new Error(`第 ${i + 1} 句口播太长了（最多 120 字），请拆短一点`), { status: 400, code: 'narration_too_long' });
    if (cleaned !== project.shots[i].narration) changed.push([project.shots[i], cleaned, i]);
  });
  const images = availableImages(session);
  for (const [shot, text, i] of changed) {
    onStatus(`按改过的口播更新第 ${i + 1} 个画面…`);
    shot.narration = text;
    delete shot.scale;
    try {
      const r = await fillShotParams({ narration: text, template: shot.template, images, sourceText: `${project.brief}\n${text}`, signal });
      shot.params = r.params;
      project.fixes.push(...r.fixes);
      addCost(project, 'llm', r.call.cost);
    } catch (err) {
      addCost(project, 'llm', err.call?.cost);
      throwIfStopped();
      if (!err.badParams) throw err; // Key / 网络问题照常报错，改好后可以再点一次
      Object.assign(shot, fallbackShot(text, `第 ${i + 1} 个镜头`, project.fixes));
    }
    saveProject(project); // 改一句存一句：中途断了再点一次，改好的不用重来
  }
  // 上次渲染完却卡在质检时，换了风格 / 音效 / 口播就必须重新渲染，不能拿旧画面交差
  if (project.status === 'preview' || look() !== before) project.status = 'draft';
  saveProject(project);
  return runPipeline(project, { onStatus, signal });
}

/** 换音色。没提到（含空值）就不动，免得白白整片重配一遍 */
function setVoice(project, voice) {
  if (voice === undefined || voice === null || voice === '') return;
  if (!Object.hasOwn(VOICES, voice)) throw new Error(`没有「${voice}」这个音色，可选：${Object.keys(VOICES).join('、')}`);
  if (voice === project.voice) return;
  project.voice = voice;
  for (const s of project.shots) delete s.audioText; // 换音色要全部重配
}

/** 停下或失败了：项目回到改之前，之后再改不会带上这次没做成的内容 */
function rollback(before) {
  const half = loadProject(before.id).output;
  if (half && half !== before.output) fs.rmSync(path.join(projectDir(before.id), half), { force: true });
  saveProject(before);
}

/**
 * 改动画的共同外壳。finish：成片渲染好以后的登记、定稿，它没成也算这次没改成，项目一起退回；
 * from：从这份内容改起（界面上看到的是当前成品，项目文件里可能还有没出片的改动）
 */
function editSafely(args, { finish, from, ...opts }, edit) {
  return withProjectLock(String(args.project_id), async () => {
    const before = loadProject(args.project_id);
    try {
      if (from) saveProject(structuredClone(from));
      const done = await edit(args, opts);
      return finish ? { ...done, video: await finish(done) } : done;
    } catch (err) {
      rollback(before);
      throw err;
    }
  });
}

/** 改一个镜头（口播 / 模板 / 参数）或整片主题、音色，只重做受影响的部分 */
export const editExplainer = (args, opts = {}) => editSafely(args, opts, editExplainerNow);

async function editExplainerNow(args, { session, onStatus = () => {}, signal } = {}) {
  if (!hasFrameRenderer()) throw new Error(NO_RENDERER);
  const project = loadProject(args.project_id);
  if (project.status === 'preview') throw new Error('这条动画还没有开始生成：先等用户选好风格，再用 confirm_explainer 生成');
  const fixes = [];
  if (Object.hasOwn(SFX_LEVELS, args.sfx)) project.sfx = args.sfx;
  if (Object.hasOwn(BGM_OPTIONS, args.bgm)) project.bgm = args.bgm;
  if (args.theme !== undefined) {
    if (!THEMES[args.theme]) throw new Error(`没有「${args.theme}」这个主题，可选：${Object.keys(THEMES).join('、')}`);
    project.theme = args.theme;
  }
  setVoice(project, args.voice);
  if (args.shot_index !== undefined) {
    const idx = Number(args.shot_index) - 1;
    const shot = project.shots[idx];
    if (!shot) throw new Error(`没有第 ${args.shot_index} 个镜头（一共 ${project.shots.length} 个）`);
    if (args.narration !== undefined) {
      const cleaned = cleanNarration(args.narration);
      if (!cleaned) throw new Error(`镜头${idx + 1} 的口播清洗后为空，请提供可以念出来的文字`);
      shot.narration = cleaned;
    }
    const template = args.template || shot.template;
    if (!getTemplate(template)) throw new Error(`没有「${template}」这个模板`);
    const images = availableImages(session);
    if (args.params && typeof args.params === 'object' && Object.keys(args.params).length) {
      // 用户显式修改镜头参数时允许改数字（避免拒绝“把第 2 个镜头改成 35%”这类明确修改），但仍做结构/字数/范围校验
      const merged = template === shot.template ? { ...shot.params, ...args.params } : args.params;
      const params = checkParams(template, merged, `镜头${idx + 1}`, fixes, { images: images.map((i) => i.id) });
      if (!params) throw new Error(`镜头${idx + 1} 的参数不完整：「${getTemplate(template).name}」需要 ${Object.entries(getTemplate(template).params).filter(([, s]) => s.required).map(([k]) => k).join('、')}`);
      shot.params = params;
      shot.template = template;
      delete shot.scale;
    } else if (template !== shot.template || args.narration !== undefined) {
      onStatus(`为镜头 ${idx + 1} 重新设计画面…`);
      try {
        const r = await fillShotParams({ narration: shot.narration, template, images, sourceText: `${project.brief}\n${shot.narration}`, signal });
        shot.params = r.params;
        shot.template = template;
        delete shot.scale;
        fixes.push(...r.fixes);
        addCost(project, 'llm', r.call.cost);
      } catch (err) {
        addCost(project, 'llm', err.call?.cost);
        // 用户只是改一句话，原来的画面配不上新内容时换成金句画面；点名要的模板做不了才报错
        if (!err.badParams || args.template) throw err;
        Object.assign(shot, fallbackShot(shot.narration, `第 ${idx + 1} 个镜头`, fixes));
      }
    }
  }
  project.fixes = fixes;
  project.status = 'draft';
  saveProject(project);
  return runPipeline(project, { onStatus, signal });
}

/** 界面分镜微调台直出：不调用大模型，直接批量改多个镜头的口播/画面文字或换主题、音色、音效，只重画改动的镜头 */
export const quickEditExplainer = (args, opts = {}) => editSafely(args, opts, quickEditExplainerNow);

async function quickEditExplainerNow(args, { session, onStatus = () => {}, signal } = {}) {
  if (!hasFrameRenderer()) throw new Error(NO_RENDERER);
  const project = loadProject(args.project_id);
  if (project.status === 'preview') throw Object.assign(new Error('这条动画还没有开始生成'), { status: 409, code: 'not_generated' });
  const fixes = [];
  if (args.theme !== undefined) {
    if (!Object.hasOwn(THEMES, args.theme)) throw Object.assign(new Error(`没有「${args.theme}」这个主题`), { status: 400, code: 'bad_theme' });
    project.theme = args.theme;
  }
  if (args.sfx !== undefined) {
    if (!Object.hasOwn(SFX_LEVELS, args.sfx)) throw Object.assign(new Error('没有这种音效设置'), { status: 400, code: 'bad_sfx' });
    project.sfx = args.sfx;
  }
  if (args.bgm !== undefined) {
    if (!Object.hasOwn(BGM_OPTIONS, args.bgm)) throw Object.assign(new Error('没有这种背景音乐设置'), { status: 400, code: 'bad_bgm' });
    project.bgm = args.bgm;
  }
  if (args.voice !== undefined) {
    if (!Object.hasOwn(VOICES, args.voice)) throw Object.assign(new Error('没有这种配音音色'), { status: 400, code: 'bad_voice' });
    setVoice(project, args.voice);
  }
  const images = availableImages(session);
  const edits = Array.isArray(args.shots) ? args.shots : [];
  for (const item of edits) {
    const idx = Number(item?.index) - 1;
    const shot = project.shots[idx];
    if (!shot) throw Object.assign(new Error(`没有第 ${item?.index} 个镜头`), { status: 400, code: 'bad_shot' });
    if (item.narration !== undefined) {
      const cleaned = cleanNarration(item.narration);
      if (!cleaned) throw Object.assign(new Error(`第 ${idx + 1} 个镜头的口播不能为空`), { status: 400, code: 'empty_narration' });
      if ([...cleaned].length > 120) throw Object.assign(new Error(`第 ${idx + 1} 个镜头的口播太长了（最多 120 字）`), { status: 400, code: 'narration_too_long' });
      shot.narration = cleaned;
    }
    if (item.textParams && typeof item.textParams === 'object') {
      const tpl = getTemplate(shot.template);
      if (tpl) {
        const merged = { ...(shot.params || {}) };
        let touched = false;
        for (const [k, raw] of Object.entries(item.textParams)) {
          const spec = tpl.params[k];
          if (!spec || spec.type !== 'text') continue;
          const v = String(raw ?? '').trim();
          if (!v && !spec.required) {
            if (k in merged) { delete merged[k]; touched = true; }
          } else {
            if (merged[k] !== v) touched = true;
            merged[k] = v;
          }
        }
        if (touched) {
          const checked = checkParams(shot.template, merged, `镜头${idx + 1}`, fixes, { images: images.map((i) => i.id) });
          if (!checked) throw Object.assign(new Error(`第 ${idx + 1} 个镜头的画面必填文字不能为空`), { status: 400, code: 'bad_params' });
          shot.params = checked;
          delete shot.scale;
        }
      }
    }
  }
  project.fixes = fixes;
  project.status = 'draft';
  saveProject(project);
  return runPipeline(project, { onStatus, signal });
}

/** 配音文件名带内容指纹：改口播、换音色都写新文件，退回旧版后旧配音还在，不会串音 */
const audioName = (project, shot) => path.join('audio', `${crypto.createHash('sha1').update(`${voiceStamp(project.voice)}|${shot.narration}`).digest('hex').slice(0, 16)}.wav`);

/** 状态机：按 project.status 继续往下跑 */
export async function runPipeline(project, { onStatus = () => {}, signal } = {}) {
  const dir = projectDir(project.id);
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });

  // 1. 配音：只给新增或口播变了的镜头重配；以前配过同一句、同一音色的直接拿来用。
  // 旧版配音（换模型以前做的）没变就照用；只要有一句要新配，整片一起换，同一条片子里不混两种声音
  const stamp = voiceStamp(project.voice);
  const needsVoice = (s) => s.audioText !== s.narration || !s.audio || !fs.existsSync(path.join(dir, s.audio));
  const fresh = (s) => !needsVoice(s) && s.audioVoice === stamp;
  const old = project.shots.filter((s) => !needsVoice(s) && !fresh(s));
  project.revoiced = old.length > 0 && old.length < project.shots.length;
  if (project.revoiced) {
    for (const s of old) delete s.audioText;
    project.fixes = [...(project.fixes || []), '这条动画原来是旧版配音，这次整片一起换成了新配音，免得前后声音不一样'];
  }
  for (const s of project.shots) {
    const file = path.join(dir, audioName(project, s));
    if (s.audioText === s.narration || !fs.existsSync(file)) continue;
    const info = await probe(file).catch(() => null);
    if (info?.duration > 0.2) Object.assign(s, { audio: audioName(project, s), audioDur: Math.round(info.duration * 1000) / 1000, audioText: s.narration, audioVoice: stamp });
  }
  const todo = project.shots.filter(needsVoice);
  if (todo.length) {
    onStatus('配音…');
    // 同一句口播出现多次时只配一次音
    const unique = [...new Map(todo.map((s) => [audioName(project, s), s])).values()];
    const results = await synthesizeAll(
      unique.map((s) => ({ text: s.narration, outPath: path.join(dir, audioName(project, s)) })),
      { voice: VOICES[project.voice] || VOICES.female, signal, onEach: (n, total) => onStatus(`配音 ${n}/${total}…`), onCost: (yuan) => addCost(project, 'tts', yuan) },
    );
    todo.forEach((s) => {
      const i = unique.findIndex((u) => audioName(project, u) === audioName(project, s));
      s.audio = audioName(project, s);
      s.audioDur = Math.round(results[i].duration * 1000) / 1000;
      s.audioText = s.narration;
      s.audioVoice = stamp;
    });
  }
  // 中断后重跑：已经渲染过且没有任何改动，直接用现成的成片
  const prev = project.output && path.join(dir, project.output);
  if (!todo.length && ['rendered', 'checked'].includes(project.status) && prev && fs.existsSync(prev)) {
    if (project.status === 'checked') return { project, videoPath: prev };
    return finishQa(project, prev, dir, { onStatus, signal });
  }

  // 2. 时间轴 + 配音轨（便宜，每次都重算）
  project.shots = layoutShots(project.shots);
  await mixNarration(project.shots, project.shots.map((s) => path.join(dir, s.audio)), path.join(dir, 'narration.wav'));
  project.duration = project.shots[project.shots.length - 1].end;
  project.status = 'voiced';
  saveProject(project);

  // 3. 渲染
  onStatus('渲染画面 0%…');
  const out = await renderProject(project, dir, { onProgress: (p) => onStatus(`渲染画面 ${Math.round(p * 100)}%…`) });
  project.output = path.basename(out.path);
  project.renderMs = out.renderMs;
  project.sfxCount = out.sfxCount;
  Object.assign(project, out.failed);
  project.renderedShots = out.rendered;
  project.status = 'rendered';
  saveProject(project);

  // 4. 质检（检出版面溢出/压字幕时，最多自动缩小坏镜头字号重画 2 轮，零大模型和配音费用）
  const done = await finishQa(project, out.path, dir, { onStatus, signal, canHeal: true });
  // 检查完才删旧的：检查时点了停止还要退回去
  for (const f of fs.readdirSync(dir)) if (/^final_\d+\.mp4$/.test(f) && f !== project.output) fs.rmSync(path.join(dir, f), { force: true });
  return done;
}

const HEAL_SCALES = [0.86, 0.74];

async function finishQa(project, videoPath, dir, { onStatus, signal, canHeal = false } = {}) {
  let curPath = videoPath;
  const healed = new Set();
  for (let round = 0; round <= (canHeal ? HEAL_SCALES.length : 0); round++) {
    onStatus(round === 0 ? '检查成片…' : `复查已自动调整的第 ${round} 轮版面…`);
    const qa = await checkVideo({ videoPath: curPath, project, dir });
    if (qa.passed || !canHeal || !qa.issues.length || round >= HEAL_SCALES.length) {
      if (healed.size) {
        const list = [...healed].sort((a, b) => a - b).join('、');
        project.fixes = [...(project.fixes || []), `第 ${list} 个镜头版面偏满，已自动微调缩放${qa.passed ? '并通过检查' : ''}`];
      }
      project.qa = { passed: qa.passed, issues: qa.issues, checks: qa.checks };
      project.status = 'checked';
      saveProject(project);
      return { project, videoPath: curPath };
    }
    const targetScale = HEAL_SCALES[round];
    const badShots = [];
    for (const iss of qa.issues) {
      const s = project.shots[iss.shot - 1];
      if (!s || (s.scale || 1) <= targetScale) continue;
      s.scale = targetScale;
      badShots.push(iss.shot);
      healed.add(iss.shot);
    }
    if (!badShots.length) {
      project.qa = { passed: qa.passed, issues: qa.issues, checks: qa.checks };
      project.status = 'checked';
      saveProject(project);
      return { project, videoPath: curPath };
    }
    signal?.throwIfAborted();
    saveProject(project);
    onStatus(`第 ${badShots.join('、')} 个镜头版面偏满，自动微调重画中…`);
    const out = await renderProject(project, dir, { onProgress: (p) => onStatus(`微调重画 ${Math.round(p * 100)}%…`) });
    curPath = out.path;
    project.output = path.basename(out.path);
    project.renderMs = (project.renderMs || 0) + out.renderMs;
    Object.assign(project, out.failed);
    project.renderedShots = (project.renderedShots || 0) + out.rendered;
    project.status = 'rendered';
    saveProject(project);
  }
}

/** 给 Agent 的简报：镜头清单 + 质检 + 费用（不塞太多字，省 token） */
export function summarize(project) {
  const c = project.cost || {};
  return {
    project_id: project.id,
    title: project.title,
    duration: project.duration,
    theme: project.theme,
    sfx: project.sfx || 'off',
    bgm: project.bgm || 'off',
    ...(soundNote(project) ? { sound_missing: `${soundNote(project)}请告诉用户` } : {}),
    shots: project.shots.map((s, i) => ({ index: i + 1, template: s.template, narration: s.narration })),
    fixes: (project.fixes || []).slice(0, 6),
    qa: project.qa,
    ...(project.renderedShots !== undefined && project.renderedShots < project.shots.length ? { redrawn_shots: project.renderedShots } : {}),
    cost_yuan: Math.round(((c.llm || 0) + (c.tts || 0) + (c.vl || 0)) * 1000) / 1000,
  };
}
