// Agent 的剪辑工具集。真正的剪辑 / 字幕 / 调色 / 定稿在 editor.js，这里只负责工具说明和把结果讲给模型听。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineTool } from '@shareai-lab/kode-sdk';
import { WORKSPACE, session, broadcastTurn, draftOf, setDraft, sessionChanged } from './state.js';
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
import { PACES, compileEdl, emptyDoc } from '../web/edl.js';
import { COLOR_PRESETS } from './media.js';
import { checkKeywords, switchStyle, joinTokens } from './subs.js';
import { LONG_PAUSE, aboutSource, analyze, core, protectedWords, rangedOut, releasedWords, releasesAll, restoredWords, reviewCuts, sentencesLeft, userAllows, withFixes } from './cleanup.js';
import { READ_VERSION, applyReview, bothKept, readThrough, restoreLater } from './readthrough.js';
import { asksAgain, currentAsk, permit, readRequest, unquote, wantsBack } from './intent.js';
import { askModel } from './askModel.js';
import { currentTask } from './task.js';
import { applyFixes, loadDraft, noteKept, wordsHash } from './edits.js';
import { explainFailure, GUEST_MSG, plainError } from './apiErrors.js';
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

/** 给模型用的编号：哪条素材的第几个词到第几个词。模型照着填，不用抄原文 */
const idOf = (src, [a, b]) => `${src.id}:${a}-${b}`;
/** 模型填的编号 → editDoc 认的写法。别的素材的编号不能用在这条上 */
function idsFor(src, list) {
  return (Array.isArray(list) ? list : []).map((x) => {
    const [, id, range] = /^\[?(s\d+):(\d+-\d+)\]?$/.exec(String(x).trim()) || [];
    if (!id) throw new Error(`编号不对：${x}。照抄工具返回里方括号中的整个编号，例如 ${src.id}:12-15`);
    if (id !== src.id) throw new Error(`编号 ${x} 是 ${id} 的，不能用来剪 ${src.id}，什么都没剪`);
    return { id: range };
  });
}
/** 素材的文字稿，换上用户改过的字 */
const wordsOf = (src, doc) => withFixes(src.words, doc.fixes);
const short = (t, n = 40) => ([...t].length > n ? `${[...t].slice(0, n - 12).join('')}…${[...t].slice(-10).join('')}` : t);

/** 文字稿末尾附上本机检测结果，按"可以删 / 看意思 / 默认保留"分开。只提示，不替模型决定 */
export function detectionNotes(src, loud, { from = 0, to = Infinity } = {}, words = src.words) {
  const secOf = (it) => (it.words ? words[it.words[0]].s : it.gap < 0 ? 0 : words[it.gap].e);
  const items = analyze(words, src.duration, loud).filter((it) => secOf(it) >= from && secOf(it) < to);
  const at = (r) => `${words[r[0]].s.toFixed(2)}「${short(textOf(words, r))}」`;
  const line = (it) => `- [${idOf(src, it.words)}] ${at(it.words)}`;
  const group = (title, kinds, likely, fn) => {
    const list = items.filter((x) => kinds.includes(x.kind) && x.likely === likely).map(fn).filter(Boolean);
    return list.length ? [title, ...list] : [];
  };
  const kept = items.filter((x) => x.words && x.likely === 'keep').slice(0, 40)
    .map((it) => { const [a, b] = it.words; return `${words[a].s.toFixed(2)}「${short(textOf(words, [a, Math.min(words.length - 1, it.kind === 'weak' ? b + 1 : b)]), 16)}」`; });
  const apart = (i) => i > 0 && words[i]?.s - words[i - 1].e >= 0.25; // 第 i 个词前面有没有停一下
  const fillers = items.filter((x) => x.kind === 'filler' && x.sure).length;
  const lines = [
    ...group('单独的口头禅（前后都断开）：', ['weak'], 'cut', line),
    ...items.filter((x) => x.kind === 'filler' && !x.sure && x.likely === 'cut').map(line),
    ...(fillers ? [`句子里的"嗯、呃"${fillers} 处：传 clean=true 会全部删掉（回答别人的"嗯"不在内）`] : []),
    ...group('单独一声，看上下文决定：', ['filler'], 'ask', (it) => `${line(it)}：前一句不是问句。一个人讲的口播里就是语气词，可以删；两个人对话里可能是回应`),
    ...group('也可能是口头禅，去掉后句子照样通顺才删：', ['weak'], 'ask', ({ words: [a, b] }) => (apart(a) && apart(b + 1) ? line({ words: [a, b] }) : '')),
    ...(kept.length ? [`默认保留（正常词、有意重复或回答，不是废话）：${kept.join('、')}`] : []),
    ...items.filter((x) => x.kind === 'loud').map((it) => `- 停顿 ${(it.gap < 0 ? 0 : words[it.gap].e).toFixed(2)}–${(words[it.gap + 1]?.s ?? src.duration).toFixed(2)} 里有声音但没识别出字：不要当静音剪掉`),
  ];
  return lines.length ? `\n【${src.id} 检测提示】方括号里是编号，要删就把编号写进 cut_ids\n${lines.join('\n')}` : '';
}

const LIST_MAX = 40;
/** 剪掉的内容里要请模型核对的：content 正文，maybe 拿不准的。only 传了就只看这些词 */
async function suspiciousCuts(video, only) {
  const src = video.edit && session.videos.get(video.edit.source_id);
  if (!src?.words?.length) return {};
  const { doc } = video.edit;
  const words = wordsOf(src, doc);
  const items = analyze(words, src.duration, await loudGapsOf(src).catch(() => null)); // 成片已经做好了，这时点停止也不该算失败
  const { maybe, content } = reviewCuts(words, only || doc.cutWords, items);
  const cut = new Set(doc.cutWords);
  const stop = (i) => i < 0 || /[。！？!?]$/.test(words[i].w);
  /** 删完以后，这一句读起来是什么样 */
  const left = (a, b) => {
    while (!stop(a - 1)) a--;
    while (b < words.length - 1 && !stop(b)) b++;
    return joinTokens(words.slice(a, b + 1).filter((_, k) => !cut.has(a + k)).map((w) => w.w));
  };
  const more = content.length + maybe.length - Math.min(content.length, LIST_MAX) - Math.min(maybe.length, LIST_MAX);
  return {
    content: content.slice(0, LIST_MAX).map(({ a, b, answer }) => ({ id: idOf(src, [a, b]), start: round2(words[a].s), end: round2(words[b].e), text: textOf(words, [a, b]), ...(answer ? { answer: true } : {}) })),
    maybe: maybe.slice(0, LIST_MAX).map(({ a, b, item }) => ({ id: idOf(src, [a, b]), text: textOf(words, [a, b]), ...(item.keep ? { later: textOf(words, item.keep), why: item.reason } : { now_reads: left(a, b) }) })),
    ...(more > 0 ? { more: `还有 ${more} 处没列出来，用 read_transcript(source_id=${video.id}) 把成片从头读一遍，看有没有误删` } : {}),
  };
}

/** 成片里还留着的每句话和它占几秒：[{ s, line }]，用来核对成片、压到指定时长 */
export function keptSentences(src, doc) {
  const words = wordsOf(src, doc);
  const segs = compileEdl(src.words, doc, src.duration);
  return sentencesLeft(words, doc.cutWords).map(([a, b]) => {
    const to = words[b + 1]?.s ?? src.duration;
    const seconds = segs.reduce((n, x) => n + Math.max(0, Math.min(x.end, to) - Math.max(x.start, words[a].s)), 0);
    return { s: words[a].s, line: `[${idOf(src, [a, b])}] ${seconds.toFixed(1)}秒 ${short(textOf(words, [a, b]), 60)}` };
  });
}
/** 从第 start 秒起的一页。返回 { lines, more: 还有下文时的提示 } */
export function keptPage(videoId, list, start = 0, limit = PAGE_CHARS) {
  const from = list.filter((x) => x.s >= start);
  let size = 0;
  const n = from.findIndex((x) => (size += x.line.length + 1) > limit);
  const lines = (n < 0 ? from : from.slice(0, Math.max(1, n))).map((x) => x.line);
  const next = from[lines.length];
  return { lines, more: next ? `还没列完，后面用 read_transcript(source_id=${videoId}, start=${(Math.floor(next.s * 100) / 100).toFixed(2)}) 接着读` : '' };
}

const MANY_TRIMS = 5; // 一轮里同一条素材剪这么多次还没定稿，多半在来回试
const MAX_TRIMS = 8;
const trims = new WeakMap(); // 这一轮活 → Map(素材 ID → { count 剪了几次, target 用户要的时长, last 最近的成片 })

/** 别的素材里也有这几个词 */
const elsewhere = (src, words, r, all = spokenSources()) => all.some((v) => v !== src && core(textOf(v.words, [0, v.words.length])).includes(core(textOf(words, r))));
/** 说这句话时已经有的素材（had 见 index.js 的 runChat）；没记的按都有算 */
const sourcesThen = (c) => spokenSources().filter((v) => !c.had || c.had.includes(v.id));
/** 用户明确说了这条素材从哪到哪、剪掉哪一截：他不要的词。有几条素材时要点名是哪条 */
const cutByRange = (text, src, words, then = spokenSources()) => rangedOut(aboutSource(text, src, spokenSources(), then.length === 1 && then[0] === src), words);
/** 用户这段话里点名说可以删的词。没说是哪条素材、别的素材里也有同样的话，就说不清是哪一处，不算 */
function pointedOut(text, src, words, then = spokenSources()) {
  const all = spokenSources();
  const sure = aboutSource(text, src, all, false);
  const out = releasedWords(aboutSource(text, src, all, then.includes(src)), words);
  if (sure) return out;
  for (const r of runsOf(out)) if (elsewhere(src, words, r, then)) for (let i = r[0]; i <= r[1]; i++) out.delete(i);
  return out;
}
/** 从头到现在的聊天记录，包括已经不在界面上显示的 */
const historyOf = (guest = session.guest) => { const key = guest ? 'guestChat' : 'chat'; return [...(session.older?.[key] || []), ...(session[key] || [])]; };
const userTexts = () => historyOf().filter((c) => c.role === 'user').map((c) => c.text);
/** 用户这一轮的要求。只说了"可以，开始吧"的，连着要方案时说的那几句一起算；更早的、模型转述的都不算 */
const currentRequest = () => { const all = userTexts(); return all.slice(currentAsk(all)).join('\n'); };
const spokenSources = () => [...session.videos.values()].filter((v) => v.kind === 'source' && v.words?.length);
/** 用户这一轮有没有明确要删这条素材的这一处。没点名是哪条时，别的素材里都没有这个词才算 */
function askedToCut(src, words) {
  const all = spokenSources();
  return ([a, b], kind) => {
    const want = core(textOf(words, [a, b]));
    const only = all.every((v) => v === src || !core(textOf(v.words, [0, v.words.length])).includes(want));
    return userAllows(aboutSource(currentRequest(), src, all, only), words, [a, b], kind);
  };
}
/** 用户说"只收超过 N 秒的停顿"时的 N，没说返回 0 */
function askedPause(src) {
  const N = '(半|[\\d.]+|[一二两三四五六七八九十])\\s*秒';
  for (const p of aboutSource(currentRequest(), src, spokenSources(), true).split('，')) {
    if (!/停顿|空白|静音|气口|没声/.test(p)) continue;
    const [, x, y] = new RegExp(`(?:超过|大于|多于|长于|超出)了?\\s*${N}|${N}(?:钟)?(?:以上|往上)`).exec(p) || [];
    const n = x || y;
    if (n) return n === '半' ? 0.5 : Number(n) || '零一二三四五六七八九十'.indexOf(n === '两' ? '二' : n);
  }
  return 0;
}
/** 用户最近几句话，最新的在最后：通读时要照着做 */
const recentRequests = () => ((session.guest ? session.guestChat : session.chat) || []).filter((c) => c.role === 'user').slice(-3).map((c, i, l) => `${i === l.length - 1 ? '这次说' : '之前说'}：${c.text}`).join('\n');
/** 用户这一轮要不要给这条素材找说错重说（见 intent.js）。只回了句"开始吧"，就看上一句 */
const readingWanted = (src) => rulesFor(src).read;
/** 这一轮对这条素材准做什么（见 intent.js 的 permit）。每次动手前都重新算，不看以前剪过、读过什么 */
function rulesFor(src) {
  const users = historyOf().filter((c) => c.role === 'user');
  const said = users.map((c) => c.text);
  const from = currentAsk(said);
  const all = spokenSources();
  const names = all.map((v) => v.name?.replace(/\.\w+$/, ''));
  const asks = users.map((c, n) => { const whole = unquote(c.text, names); return { ...readRequest(aboutSource(whole, src, all, n >= from || !c.had || c.had.includes(src.id))), hold: readRequest(whole).hold }; });
  return permit(asks.slice(from), asks.slice(0, from));
}
/**
 * 这条素材里用户要一直留着的词：说过"别删"的、剪掉后又加回来的。从头按先后算一遍，
 * 直到用户自己点名说可以删（或在文字稿页自己删了，撤回就不算）才放开；换说法、确认方案、再剪一次都不影响。访客这边，主人要留的也留。
 * 点了名的只管那条素材；没点名的只管说话时已经有的，几条里都有这句话就每条都留，并记在 unsure 里。
 * 后来又明确说这条从哪到哪、剪掉哪一截的，夹在里面的没点名的就让开；只用来指位置的那句（"三点那句前面的"）仍然留着
 */
function keptWords(src, words) {
  const hash = wordsHash(src.words);
  const all = spokenSources();
  const fold = (guest) => {
    const kept = new Map(); // 词 → { unsure 分不清说的哪条素材, named 点了名或自己加回来的 }
    const dropped = new Map(); // 用户在文字稿页自己删掉、因此放开的，撤回时要还原
    for (const c of historyOf(guest)) {
      if (c.source === src.id && c.hash === hash) {
        for (const i of c.free) if (kept.has(i)) { dropped.set(i, kept.get(i)); kept.delete(i); }
        for (const i of c.undo || []) if (dropped.has(i)) { kept.set(i, dropped.get(i)); dropped.delete(i); }
        for (const i of c.back) kept.set(i, { named: true });
      }
      if (c.role !== 'user') continue;
      const then = sourcesThen(c);
      const mine = aboutSource(c.text, src, all, then.includes(src), true);
      if (releasesAll(mine)) { kept.clear(); dropped.clear(); }
      if (kept.size + dropped.size) for (const i of pointedOut(c.text, src, words, then)) { kept.delete(i); dropped.delete(i); }
      const range = cutByRange(c.text, src, words, then);
      for (const i of range) if (!range.edge.has(i)) for (const m of [kept, dropped]) if (m.has(i) && !m.get(i).named) m.delete(i);
      const pick = (text) => new Set([...protectedWords(text, words), ...restoredWords(text, words)]);
      const [sure, maybe] = [pick(aboutSource(c.text, src, all, false, true)), pick(mine)];
      for (const r of runsOf(pick(c.text))) {
        const only = then.includes(src) && !elsewhere(src, words, r, then); // 别的素材里没有这句，说的只能是这条
        for (let i = r[0]; i <= r[1]; i++) if (sure.has(i)) kept.set(i, { named: true }); else if ((only || maybe.has(i)) && (!kept.has(i) || (only && kept.get(i).unsure))) kept.set(i, { unsure: !only });
      }
    }
    return kept;
  };
  const list = [fold(false), ...(session.guest ? [fold(true)] : [])];
  const out = new Set(list.flatMap((m) => [...m.keys()]));
  out.unsure = new Set([...out].filter((i) => !list.some((m) => m.has(i) && !m.get(i).unsure)));
  return out;
}
const runsOf = (list) => [...list].sort((a, b) => a - b).reduce((out, i) => { if (out.at(-1)?.[1] === i - 1) out.at(-1)[1] = i; else out.push([i, i]); return out; }, []);
const KEPT_WHY = '用户说了不要删，或剪掉后又加回来的';
/** 这一轮里刚加回来的词：同一轮再通读时不能又删掉 */
const broughtBack = new WeakMap();
const backNow = (id) => broughtBack.get(currentTask())?.get(id) || [];
/** 用户还没让动手 */
function mustWait(rules) {
  if (rules.hold) throw new Error('用户要先看方案，这一轮什么都不能剪。把打算怎么剪说清楚（用户要去废话的，确认后会通读并去掉说错重说的，方案里点出是哪几处），然后结束这一轮，等用户确认');
}
/** 这一轮活里各条素材通读的结果：素材 ID → 'ok' 读成了，'failed' 没成一次，'又没成' 不再自动重试 */
const readings = new WeakMap();
const readingOf = (id) => readings.get(currentTask())?.get(id);
function markReading(id, state) {
  const task = currentTask();
  if (!task) return;
  if (!readings.has(task)) readings.set(task, new Map());
  readings.get(task).set(id, state);
}
const warned = new WeakSet(); // 定稿时已经提醒过一次的活
const finals = new WeakMap(); // 这一轮活 → 定稿的视频 ID
const sourcesOf = (v) => [...new Set(v?.kind === 'source' ? [v.id] : (v?.map || []).map((m) => m.source_id))].map((id) => session.videos.get(id)).filter((x) => x?.kind === 'source' && x.words?.length);
/** 定稿的片子里，用户要求找说错重说、却没查成的素材 */
const unread = (v) => sourcesOf(v).filter((src) => readingWanted(src) && readingOf(src.id) !== 'ok');
/** 这一轮结束时由程序补上的实话：没查成就不能让用户以为剪干净了。没有要说的返回空 */
export function unreadNote() {
  const list = unread(session.videos.get(finals.get(currentTask())));
  if (!list.length) return '';
  return `提醒：${spokenSources().length > 1 ? list.map((v) => v.name || v.id).join('、') : ''}说错重说的地方这次没有检查成，成片里可能还留着说错的话，不算剪干净。可以再发一次“去掉说错重说的”，或到「文字稿」页看一眼。`;
}

/**
 * 找说错重说。结果存进数据文件夹：素材没变就用上次的，不再花钱。
 * 上次通读时已经剪掉、现在又放回来的话，那次没当成片内容看过，要重读；用户说再查一遍的，这一轮里重读一次。
 * 通读时要留、现在可以删了的，那次没往外挑，也要重读。
 * 存的只是"哪里可能说错"，删不删每次都由 review 按当前的要求和要留的话重新定
 */
const readNow = new WeakMap(); // 这一轮活 → 这一轮里真的读过的
async function readSource(src, words, cut, { scope, kept }) {
  const req = currentRequest();
  const key = crypto.createHash('sha1').update(JSON.stringify([READ_VERSION, scope, process.env.MODEL_ID, !!session.guest, src.id, src.path, words.map((w) => [w.w, w.s, w.e])])).digest('hex').slice(0, 16);
  const file = path.join(WORKSPACE, 'cache', `${key}.read.json`);
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (old.cut.every((i) => cut.has(i)) && old.kept.every((i) => kept.has(i)) && (!asksAgain(req) || readNow.get(currentTask())?.has(key))) return old.result;
  } catch { /* 没读过，或存坏了：重新读 */ }
  broadcastTurn({ type: 'status', text: '正在通读一遍' });
  const hold = runsOf(kept).map((r) => `「${short(textOf(words, r))}」`).join('、');
  const result = await readThrough(words, cut, `${recentRequests()}${hold ? `\n这些原话用户要留着，不能删：${hold}` : ''}`, askModel, { scope });
  const task = currentTask();
  if (task) { if (!readNow.has(task)) readNow.set(task, new Set()); readNow.get(task).add(key); }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ request: req, cut: [...cut], kept: [...kept], result }));
    fs.renameSync(`${file}.tmp`, file);
  } catch (err) { console.error('通读结果没存上，下次要重新读:', err.message); }
  return result;
}
/**
 * 剪完通读一遍（见 readthrough.js）。返回 { doc, ...结果 }；模型没答上来就照原样剪，结果里说明没读成。
 * leftover：压过时长，只清删剩的残句
 */
async function review(src, words, doc, before, { asked, kept, scope, leftover = false, cutOnly = leftover }) {
  const same = { doc, changes: [], refused: [], unsure: [] };
  try {
    // 找说错重说时给它看没剪过的原文：先看到剪了一半的稿子，反而会以为那样就对
    const r = leftover ? await readThrough(words, new Set(doc.cutWords), recentRequests(), askModel, { leftover }) : await readSource(src, words, new Set(before.cutWords), { scope, kept });
    const items = analyze(words, src.duration, null);
    const x = applyReview(words, doc, before, r.fixes, { items, request: currentRequest(), keep: kept, asked, cutOnly, laterWins: !leftover });
    if (!leftover) markReading(src.id, 'ok');
    return { ...x, spared: x.refused.filter(([a, b]) => { for (let i = a; i <= b; i++) if (kept.has(i)) return true; return false; }), unsure: r.unsure, lost: r.dropped, both: x.held.map((h) => bothKept(words, h)) };
  } catch (err) {
    if (err.fatal || currentTask()?.ctrl.signal.aborted) throw err; // 欠费、Key 无效、硬盘满：什么都没剪就停下说清楚
    console.error('通读没成功:', err.message);
    if (!leftover) markReading(src.id, readingOf(src.id) ? '又没成' : 'failed');
    return { ...same, failed: true };
  }
}
/** 多段拼接时，每条素材也各通读一遍，把说错的从要保留的片段里挖掉。返回 { segments, notes, unsure } */
async function reviewSegments(segments, ids) {
  let out = segments.map((s) => ({ ...s, start: Number(s.start), end: Number(s.end) }));
  const notes = [];
  const unsure = [];
  for (const id of ids) {
    const src = getVideo(id);
    if (src.kind !== 'source' || !src.words?.length) continue;
    const words = wordsOf(src, loadDraft(src).doc);
    const inside = ({ s, e }) => out.some((x) => x.source_id === id && (s + e) / 2 >= x.start && (s + e) / 2 < x.end);
    const doc = { ...emptyDoc(), cutWords: words.flatMap((w, i) => (inside(w) ? [] : [i])) };
    const kept = keptWords(src, words);
    const r = await review(src, words, doc, emptyDoc(), { asked: askedToCut(src, words), kept, scope: rulesFor(src).scope, cutOnly: true });
    notes.push(...(r.spared || []).map((x) => `${id}：${words[x[0]].s.toFixed(2)}「${short(textOf(words, x))}」没有删：${KEPT_WHY}，汇报时说一句`));
    for (const [a, b] of r.changes.flatMap((c) => c.cut)) {
      const from = a ? Math.min(words[a].s, words[a - 1].e + 0.12) : 0; // 前后各留一点气口
      const to = b + 1 < words.length ? Math.max(words[b].e, words[b + 1].s - 0.12) : src.duration;
      out = out.flatMap((x) => (x.source_id !== id || x.end <= from || x.start >= to ? [x] : [{ ...x, end: from }, { ...x, start: to }].filter((y) => words.some((w) => (w.s + w.e) / 2 >= y.start && (w.s + w.e) / 2 < y.end))));
    }
    const said = reviewNotes(words, [r], true);
    notes.push(...[said.mistakes, (said.not_fixed || []).map((t) => `没改成，原话还留着：${t}`)].flat().map((t) => `${id}：${t}`));
    unsure.push(r);
  }
  return { segments: out, notes, unsure };
}
/** 通读改了什么，讲给模型听 */
function reviewNotes(words, list, asks) {
  const say = (rs) => rs.map(([a, b]) => `${words[a].s.toFixed(2)}「${short(textOf(words, [a, b]))}」`).join('、');
  const changes = list.flatMap((r) => r.changes);
  const lost = list.flatMap((r) => r.lost || []).slice(0, 5);
  return {
    ...(asks ? { mistakes: list.some((r) => r.failed) ? '说错重说的这次没能自动查，一处都没处理：自己看一遍文字稿，有就用 cut 写；汇报时必须写明这一步没做成，不能说已经剪干净' : changes.length ? changes.map((c) => [c.cut.length ? `删了 ${say(c.cut)}` : '', c.back.length ? `加回 ${say(c.back)}` : '', c.why].filter(Boolean).join('；')) : lost.length || list.some((r) => r.both?.length) ? '通读过，什么都没删' : '通读过，没有说错重说的' } : {}),
    ...(asks && lost.length ? { not_fixed: lost, not_fixed_note: '通读觉得这几处可能有问题，但没给出能用的改法，原话都留着：对照文字稿看一眼，确实说错了才用 cut 删；没删就如实告诉用户' } : {}),
    ...(asks && changes.length ? { mistakes_note: '这几处已经改好、连起来读过，不要再加回来，也不用再删' } : {}),
  };
}
const unsureWarnings = (list) => [...new Set(list.flatMap((r) => r.both || []))].map((t) => `${t}：说法不一样，判断不了哪个对。两处都没删，都还在成片里，别自己选一处删；汇报时别说删了，写明这两处的秒数和内容，请用户核对`).concat(unsureLines(list));
const unsureLines = (list) => list.flatMap((r) => r.unsure).slice(0, 5).map((t) => `前后说法可能不一样，分不清哪个对，都留着：汇报时用一句话请用户核对：${t}`);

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
      '读取素材的词级文字稿（传成片 ID 时，返回成片里留下的每句话）。格式：每行若干个 `开始秒|词`，行尾 `‖结束秒` 是本行最后一个词的结束时间；' +
      '`—— 停顿 X.XXs（a → b）——` 表示 a 到 b 之间没有识别出文字。所有时间都是该素材原始时间轴上的秒数。' +
      '末尾如有「检测提示」，是本机算出来的说错重说、口头禅和有声停顿，带编号，剪的时候直接填编号。很长的素材一次给不完，按末尾提示用 start 接着读。',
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
        const from = src.edit && session.videos.get(src.edit.source_id);
        if (from?.words?.length) {
          const page = keptPage(id, keptSentences(from, src.edit.doc), Number(args.start) || 0, Math.floor(PAGE_CHARS / ids.length));
          parts.push(`【${id} 成片里留下的话，编号和秒数对应 ${from.id}】\n${page.lines.join('\n')}${page.more ? `\n【${page.more}】` : ''}`);
          continue;
        }
        if (!src.words?.length) { parts.push(packTranscript(src)); continue; }
        const { doc, baseId } = loadDraft(src);
        const page = pageOf(src, applyFixes(src.words, doc.fixes), Number(args.start) || 0, Math.max(4000, Math.floor(PAGE_CHARS / ids.length)));
        parts.push(page.text + detectionNotes(src, await loudGapsOf(src), page, wordsOf(src, doc)) + page.more
          + (baseId ? `\n【${src.id} 当前成品 ${baseId}${session.videos.get(baseId)?.edit?.by === 'user' ? '（用户手动改过，重剪时以它为基础）' : ''} 剪掉了】${describeCuts(src, doc) || '什么都没剪'}` : ''));
      }
      return parts.join('\n\n');
    },
  });

  const cutAndConcatTool = defineTool({
    name: 'cut_and_concat',
    description:
      '拼接工具：从一个或多个素材中挑出片段，按给定顺序拼成新视频。适合多素材拼接、调换顺序、只截取某几段；单条口播去废话、压到多少秒以内都用 trim_speech（压时长传 target_seconds）。时间用素材原始时间轴的秒数。' +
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
      fix_mistakes: { type: 'boolean', description: '要顺便去掉说错、重录、录制时的闲话就传 true：每条素材会自动通读，把说错的挖掉，segments 写整段就行', required: false, default: false },
      pace: { type: 'string', description: '句子之间留的气口：tight 紧凑、natural 自然、relaxed 舒缓。不传就用自然；在成片上再剪时沿用它原来的', enum: Object.keys(PACES), required: false },
    },
    async exec(args) {
      // 要不要通读按用户的话定，AI 漏传、多传都不算数；看不出来才听它的
      const used = [...new Set((args.segments || []).map((s) => s.source_id))].map(getVideo).filter((v) => v.kind === 'source');
      let segments = args.segments;
      const added = [];
      for (const src of used.filter((v) => v.words?.length)) {
        const rules = rulesFor(src);
        mustWait(rules);
        // 片段里没包含的话等于删掉：要留的、不许动的都得在里面
        const { doc } = loadDraft(src);
        const words = wordsOf(src, doc);
        const kept = keptWords(src, words);
        const meant = new Set([...pointedOut(currentRequest(), src, words), ...cutByRange(currentRequest(), src, words)]);
        const had = new Set(doc.cutWords);
        const inside = ({ s, e }) => segments.some((x) => x.source_id === src.id && (s + e) / 2 >= Number(x.start) && (s + e) / 2 < Number(x.end));
        const out = words.flatMap((w, i) => (!inside(w) && !had.has(i) ? [i] : []));
        const lost = runsOf(out.filter((i) => (kept.has(i) && !kept.unsure.has(i)) || (rules.content === false && !meant.has(i))));
        if (lost.length) throw new Error(`什么都没剪。这些话${rules.content === false ? '不能删，用户没有要求剪内容' : `要留着（${KEPT_WHY}）`}，segments 里却没有包含：${lost.slice(0, 8).map(([a, b]) => `${words[a].s.toFixed(2)}–${words[b].e.toFixed(2)}「${short(textOf(words, [a, b]))}」`).join('、')}。补上再调用；用户的意思确实是不要这些话，就先问清楚，等用户点名说可以删`);
        // 分不清用户要留的是哪条素材里的：补进成片，不为这个拒绝出片
        for (const [a, b] of runsOf(out.filter((i) => kept.unsure.has(i)))) {
          const [s, e] = [words[a].s, words[b].e];
          const before = segments.findLastIndex((x) => x.source_id === src.id && Number(x.start) <= s);
          const at = before < 0 ? segments.findIndex((x) => x.source_id === src.id) : before + 1;
          const start = Math.max(s, ...segments.filter((x) => x.source_id === src.id && Number(x.start) <= s).map((x) => Number(x.end)));
          const end = Math.min(e, ...segments.filter((x) => x.source_id === src.id && Number(x.start) > s).map((x) => Number(x.start)));
          segments = [...segments.slice(0, at), { source_id: src.id, start, end }, ...segments.slice(at)];
          added.push(`${src.id} 的「${short(textOf(words, [a, b]))}」（${s.toFixed(2)} 秒）用户说过要留，但几条素材里都有、分不清是哪条，已经补进成片：汇报时说一句，不要的话请用户说清是哪条素材的`);
        }
      }
      const ids = used.filter((v) => readingWanted(v) ?? args.fix_mistakes === true).map((v) => v.id);
      const read = ids.length ? await reviewSegments(segments, ids) : { segments, notes: [], unsure: [] };
      const { video, removed, warnings: lack } = await cutSegments(read.segments, { pace: args.pace });
      const warnings = [...added, ...lack, ...unsureWarnings(read.unsure)];
      const { content = [], maybe = [], more } = await suspiciousCuts(video);
      return {
        video_id: video.id, duration: video.duration, segments: video.map.length, url: video.url, removed, ...cardsOff(video),
        ...(read.notes.length ? { mistakes: read.notes, mistakes_note: '说错重说的已经处理好，不用再剪' } : {}),
        ...(warnings.length ? { warnings } : {}),
        ...(content.length + maybe.length ? { check_content: [...content, ...maybe], check_note: 'check_content 是被删掉的正文，或拿不准是不是废话的。若不是有意删的，把它们加回 segments 再剪一次；有意删的不用管' } : {}),
        ...(more ? { check_more: more } : {}),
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
      clean: { type: 'boolean', description: '去废话时传 true：自动删掉句子里的"嗯、呃"。回答别人的"嗯"、口头禅不会自动删，用 cut_ids 或 cut 写', required: false, default: false },
      fix_mistakes: { type: 'boolean', description: '要去掉说错、重录、录制时的闲话就传 true：会另外把全文通读一遍，自己找出来只留说对的那遍，不用你在 cut 里写。用户只要求删别的、或说不要动内容时不传', required: false, default: false },
      cut_ids: { type: 'array', description: '要删的内容的编号，照抄检测提示、kept_sentences 里方括号中的整个编号，如 "s1:27-36"，不能自己拼。有编号的优先用它，不用抄原文', required: false, items: { type: 'string' } },
      cut: { type: 'array', description: '没有编号的内容才用它：要删掉的范围（原始时间轴秒数，从第一个要删的词开始到最后一个要删的词结束）', required: false, items: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' }, text: { type: 'string', description: '这段范围的原文，照抄文字稿，用来核对时间有没有写错' } }, required: ['start', 'end', 'text'] } },
      restore_ids: { type: 'array', description: '要加回来的内容的编号，照抄 check_content、check_maybe 里的 id', required: false, items: { type: 'string' } },
      restore: { type: 'array', description: '之前删掉、现在要加回来的范围（原始时间轴秒数），没有编号时用', required: false, items: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' }, text: { type: 'string', description: '这段范围的原文，照抄文字稿' } }, required: ['start', 'end', 'text'] } },
      pause_over: { type: 'number', description: `触发门槛：只收超过这么多秒的停顿，不到的一处不动。它不是收紧后的长度，收完剩多长由 pace 定（自然约 0.25 秒）。一般 ${LONG_PAUSE}，要求紧凑时 0.3；用户说"只收超过 N 秒的"就填 N；嫌太赶就调大，之前自动收的会放回来；用户没让动停顿就不传`, required: false },
      keep_pauses: { type: 'array', description: '用户说是故意留的停顿：照抄文字稿里那处停顿的起止时间，不会被 pause_over 压掉，以后再剪也留着。用户说都不用留了才传空列表', required: false, items: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' } }, required: ['start', 'end'] } },
      pace: { type: 'string', description: '收紧后的停顿和切口处留多长：tight 约 0.1 秒、natural 约 0.25 秒、relaxed 约 0.45 秒。不传则保持原来的', enum: Object.keys(PACES), required: false },
      target_seconds: { type: 'number', description: '用户要求压到某个时长时传（秒）。会返回还留着的每句话的编号和秒数 kept_sentences，据此一次选够要删的句子', required: false },
    },
    async exec(args) {
      const src = getVideo(args.source_id);
      const task = currentTask();
      const rules = rulesFor(src);
      mustWait(rules);
      if (task && !trims.has(task)) trims.set(task, new Map());
      const turn = (task && trims.get(task).get(src.id)) || { count: 0, target: 0, last: '' };
      const count = turn.count + 1;
      for (const r of [...(args.cut || []), ...(args.restore || [])]) if (typeof r?.text !== 'string') throw new Error('cut / restore 的每一条都要带 text：照抄这段范围的原文');
      const timed = (list) => (list || []).map(({ start, end, text }) => ({ start, end, text })); // 夹带的编号不算数，一律核对原文
      const cut = [...idsFor(src, args.cut_ids), ...timed(args.cut)];
      const restore = [...idsFor(src, args.restore_ids), ...timed(args.restore)];
      // 次数用完了，误删的仍然可以加回来，但只能加回来
      if (count > MAX_TRIMS) {
        const more = count <= MAX_TRIMS + 2;
        const only = restore.length && !cut.length && args.clean !== true && !args.fix_mistakes && ['pause_over', 'keep_pauses', 'pace'].every((k) => args[k] === undefined);
        if (!more || !only) throw new Error(`${src.id} 这一轮已经剪了 ${turn.count} 次，不能再剪了${more ? '（误删的还可以加回来：只传 restore_ids，别的都不传）' : ''}。直接用 ${turn.last} 调用 set_final，如实告诉用户现在的时长和还差什么，没删成的请用户到「文字稿」页点一下`);
      }
      const floor = askedPause(src);
      const { doc: draft } = loadDraft(src);
      const kept = src.words?.length ? keptWords(src, wordsOf(src, draft)) : new Set();
      const named = askedToCut(src, wordsOf(src, draft));
      const ranged = src.words?.length ? cutByRange(currentRequest(), src, wordsOf(src, draft)) : new Set();
      const asked = (r, kind) => !runsOf(kept).some(([a, b]) => a <= r[1] && r[0] <= b) && (named(r, kind) || Array.from({ length: r[1] - r[0] + 1 }, (_, k) => r[0] + k).every((i) => ranged.has(i)));
      const spared = new Set(); // 要留着、所以没删的词
      const denied = new Set(); // 用户没让动这类内容、所以没删的词
      if (floor && args.pause_over !== undefined && args.pause_over < floor) throw new Error(`用户说的是只收超过 ${floor} 秒的停顿，什么都没剪：pause_over 填 ${floor}，比它短的停顿不能动`);
      const target = Number(args.target_seconds) || turn.target; // 这一轮里对这条素材说过一次就一直算
      // 要不要通读按用户的话定，AI 漏传、多传都不算数；看不出来才听它的。
      // 这一轮已经读过就不再强加：AI 后来加回来的，不能又被删掉
      const want = rules.read;
      const fix = want === null ? args.fix_mistakes === true : want && (args.fix_mistakes === true || !['ok', '又没成'].includes(readingOf(src.id)));
      const reads = [];
      const reading = async (doc, before) => {
        const ws = wordsOf(src, doc);
        const cutBefore = new Set(before.cutWords);
        /** 不管是谁要删的，最后都过这一关：要留的、这一轮不许动的，放回去 */
        const guard = (checkKind) => {
          const fresh = doc.cutWords.filter((i) => !cutBefore.has(i));
          const label = new Map();
          if (checkKind) for (const it of analyze(ws, src.duration, null)) if (it.words && ['filler', 'weak'].includes(it.kind)) for (let i = it.words[0]; i <= it.words[1]; i++) label.set(i, it);
          const back = new Set();
          const meant = new Set([...pointedOut(currentRequest(), src, ws), ...ranged]);
          for (const r of runsOf(fresh)) {
            const all = checkKind && core(textOf(ws, r)).length > 1 && asked(r);
            for (let i = r[0]; i <= r[1]; i++) {
              if (kept.has(i)) { back.add(i); spared.add(i); } else if (checkKind && !all && (label.has(i) ? rules.filler : rules.content) === false && !meant.has(i)) { back.add(i); denied.add(i); }
            }
          }
          if (back.size) doc = { ...doc, cutWords: doc.cutWords.filter((i) => !back.has(i)) };
        };
        guard(true);
        const again = new Set([...kept, ...backNow(src.id), ...before.cutWords.filter((i) => !doc.cutWords.includes(i))]);
        const run = async (opts) => {
          if (opts.leftover) status('正在通读一遍');
          const x = await review(src, ws, doc, before, { asked, kept: again, scope: rules.scope, ...opts });
          for (const [a, b] of x.spared || []) for (let i = a; i <= b; i++) spared.add(i);
          reads.push(x);
          doc = x.doc;
        };
        // AI 自己点名删的也过一遍保险：不能删了改口后的、留下说错的。压时长是有意删正文，不管
        if (!target) {
          const had = new Set(before.cutWords);
          const gone = new Set(doc.cutWords);
          const mine = doc.cutWords.filter((i) => !had.has(i)).reduce((out, i) => { if (out.at(-1)?.[1] === i - 1) out.at(-1)[1] = i; else out.push([i, i]); return out; }, []);
          const both = [];
          for (const r of mine) {
            if (!asked(r)) both.push(...restoreLater(ws, r, gone, currentRequest()).map((two) => bothKept(ws, two)));
          }
          if (both.length) { reads.push({ changes: [], refused: [], unsure: [], both }); doc = { ...doc, cutWords: [...gone].sort((x, y) => x - y) }; }
        }
        if (fix) await run({});
        // 压时长是整句挑着删的，到位以后再读一遍，把删剩的残句清掉
        const seconds = compileEdl(src.words, doc, src.duration).reduce((n, x) => n + x.end - x.start, 0);
        if (target && Math.abs(seconds - target) <= target * 0.1 && doc.cutWords.length > before.cutWords.length) await run({ leftover: true });
        guard(false);
        if (denied.size && !(args.keep_pauses?.length) && JSON.stringify([doc.cutWords, doc.cutGaps, doc.pads, doc.pace]) === JSON.stringify([before.cutWords, before.cutGaps, before.pads, before.pace])) throw new Error(`什么都没剪：用户这一轮没有要求剪这类内容，或说了不要动。这次没有通读，也没有删。不要换参数再试，如实告诉用户没剪；用户真要剪，请他明说要剪什么`);
        return doc;
      };
      const r = await trimSource(src, { clean: args.clean === true && rules.filler !== false, cut, restore, asked, keep: kept, maxPause: rules.pause === false ? undefined : args.pause_over, keepPauses: args.keep_pauses, pace: rules.pause === false ? undefined : args.pace, review: reading }, { onStatus: status });
      status('');
      if (task) trims.get(task).set(src.id, { count, target, last: r.video.id });
      const over = r.video.duration - target;
      const far = target && Math.abs(over) > target * 0.1;
      const { doc } = r.video.edit;
      const words = wordsOf(src, doc);
      const cutNow = new Set(doc.cutWords);
      const back = draft.cutWords.filter((i) => !cutNow.has(i));
      if (back.length) {
        if (task) { if (!broughtBack.has(task)) broughtBack.set(task, new Map()); broughtBack.get(task).set(src.id, [...backNow(src.id), ...back]); }
        if (wantsBack(currentRequest())) noteKept(src, { back }); // 用户要加回来的，以后也不能再删；AI 自己纠正误删的只管这一轮
      }
      const stays = (set) => runsOf([...set].filter((i) => !cutNow.has(i)));
      const gone = ([a, b]) => { for (let i = a; i <= b; i++) if (!cutNow.has(i)) return false; return true; };
      const found = analyze(words, src.duration, null);
      // 第一次剪时，建议删的编号漏填了几个：列出来补上。之后再调就不提了，可能是用户自己要留的
      const missed = r.first && !restore.length && args.clean === true ? found.filter((it) => it.words && it.likely === 'cut' && !gone(it.words)) : [];
      // 通读时删的已经连起来看过，不用再核对
      const read = new Set(reads.flatMap((x) => x.changes).flatMap((c) => c.cut).flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, k) => a + k)));
      const own = r.added.filter((i) => !read.has(i));
      const { content = [], maybe = [], more } = own.length ? await suspiciousCuts(r.video, own) : {};
      const answers = content.filter((x) => x.answer);
      const shut = args.pause_over === undefined ? 0 : r.autoGaps.length;
      const warnings = [...r.warnings, ...unsureWarnings(reads)];
      const list = far ? keptPage(r.video.id, keptSentences(src, doc)) : null;
      return {
        video_id: r.video.id, duration: r.video.duration, duration_before: r.before, url: r.video.url, removed: r.removed || '没有删掉任何内容', ...cardsOff(r.video),
        ...reviewNotes(words, reads, fix),
        ...(fix && rules.scope === 'crew' ? { only_crew: '这次只找了工作人员的话和录制时的闲话，说错重说的没有检查，汇报时别说处理过' } : {}),
        ...(stays(denied).length ? { not_allowed: stays(denied).slice(0, 20).map((x) => ({ at: round2(words[x[0]].s), text: short(textOf(words, x)) })), not_allowed_note: '用户这一轮没让动这类内容，这几处没有删，不要换参数再试。告诉用户还留着，要删请他明说' } : {}),
        ...(want === false && args.fix_mistakes === true ? { mistakes: '用户没要求动说错重说的，这次没有通读，也没有删。汇报时别说处理过' } : {}),
        ...(missed.length ? { not_cut: missed.map((it) => ({ id: idOf(src, it.words), text: short(textOf(words, it.words)) })), not_cut_note: '检测提示里建议删的还有这几处没删。是漏了就用 cut_ids 补上；特意留的不用管' } : {}),
        ...(args.clean === true && found.some((it) => it.kind === 'filler' && it.sure && /嗯/.test(words[it.words[0]].w)) ? { fillers: 'clean 删的"嗯"都夹在说话人自己的话里，不是回答，不用加回来；像回答的"嗯"都没动' } : {}),
        ...(rules.pause === false && (args.pause_over !== undefined || args.pace !== undefined) ? { pauses: '用户没让动停顿，或只要求做别的，停顿一处没动' } : args.pause_over === undefined ? {} : { pauses: `收紧了 ${shut} 处超过 ${args.pause_over} 秒的停顿；不到 ${args.pause_over} 秒的都没动` }),
        // 压时长时删正文是有意的，不用逐条核对；但问题还在、回答没了的要看
        ...(answers.length && target ? { check_content: answers, check_note: '这几处前面的问题还留着，回答却删了：把回答加回来，或者连问题一起删' } : {}),
        ...(content.length && !target ? { check_content: content, check_note: '这几处不像废话，多半是误删。用户没点名要删的，马上用 restore_ids 加回来；加回来时只写这里的编号，别带上旁边说错的话' } : {}),
        ...(maybe.length ? { check_maybe: maybe, maybe_note: '这几处拿不准，对照原意看一眼：later 是后面很像的那句，说的是同一件事、后面说得更完整，就是重说，不用加回来；now_reads 是删完后这句的样子，不通顺、少了半句或意思变了就是误删。误删的用 restore_ids 加回来' } : {}),
        ...(more && !target ? { check_more: more } : {}),
        ...(r.held.length + spared.size ? { kept_back: [...stays(spared).map(([a, b]) => ({ text: textOf(words, [a, b]), at: round2(words[a].s), reason: `${KEPT_WHY}，汇报时说一句还留着` })), ...r.held.filter((h) => ![...spared].some((i) => i >= h.a && i <= h.b)).map(({ a, b, reason }) => ({ text: textOf(words, [a, b]), at: round2(words[a].s), reason }))], kept_back_note: '这几处没有删，成片里还在，不用管。用户就是要删的，请用户说清是哪条素材、连着哪几个字的那一处，或到「文字稿」页点一下' } : {}),
        ...(target ? { target: far ? `目标 ${target} 秒，现在${over > 0 ? `还多 ${over.toFixed(1)}` : `少了 ${(-over).toFixed(1)}`} 秒` : `已经接近目标 ${target} 秒，可以 set_final` } : {}),
        ...(far ? { kept_sentences: list.lines, ...(list.more ? { kept_more: list.more } : {}), kept_note: over > 0 ? '从里面挑不影响主线的整句，秒数加起来凑够要减的，一次写进 cut_ids；要点、结论和用户点名要留的不能删' : '删多了：把重要的句子用 restore 加回来' } : {}),
        ...(count >= MANY_TRIMS ? { note: `这一轮已经剪了 ${count} 次。没有明显错误就直接 set_final，差多少如实告诉用户` } : r.unchanged ? { note: '和当前成品一样，没有可改的地方' } : {}),
        ...(warnings.length ? { warnings } : {}),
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
      const task = currentTask();
      // 用户要去废话、去说错重说，AI 却一次都没剪就要定稿：挡一次
      const skipped = unread(v).filter((src) => !readingOf(src.id));
      if (skipped.length && task && !warned.has(task)) {
        warned.add(task);
        throw new Error(`用户要求去掉废话或说错重说的，${skipped.map((x) => x.id).join('、')} 还没处理：先用 trim_speech 剪（传 fix_mistakes=true；多段拼接的用 cut_and_concat），字幕和调色会自动保留，再定稿`);
      }
      const final = commitVersion(v);
      if (task) finals.set(task, v.id);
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

  const tools = [listMedia, readTranscript, cutAndConcatTool, trimSpeechTool, burnSubtitles, colorGradeTool, addVisuals, editVisual, setFinal, createExplainerTool, confirmExplainerTool, editExplainerTool, createCodeFilmTool, editCodeFilmTool];
  // 访客管不了 Key、额度和充值：工具报错会显示在对话里，AI 也会照着转述，所以在这里就换掉。原因留在日志里给主人看
  for (const t of tools) {
    const exec = t.exec;
    t.exec = async (...a) => {
      try { return await exec(...a); } catch (err) {
        // 「」里是口播原文，不拿来判断原因
        if (!session.guest || explainFailure(err.message.replace(/「(?!设置」)[^」]*」/g, ''), { guest: true }).text !== GUEST_MSG) throw err;
        console.error('[失败]', plainError(err.message));
        throw new Error(GUEST_MSG);
      }
    };
  }
  return tools;
}
