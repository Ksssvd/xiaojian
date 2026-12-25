// 口播里插动画卡片：说到重点时画面切成一张动画卡片，说话人缩成圆角小窗（或整屏卡片只留声音）。
// 卡片钉在"素材的第几个词到第几个词"上，不记秒数：之后再剪、再调，卡片都跟着那句话走。
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { session, WORKSPACE } from './state.js';
import { run, ffmpegPath, ENC_ARGS, plainPicture, keepAudio, fromStart, soundOf } from './media.js';
import { loadDraft, wordsHash } from './edits.js';
import { joinTokens } from './subs.js';
import { taskSignal } from './task.js';
import { chat } from './explainer/llm.js';
import { catalogText } from './explainer/storyboard.js';
import { checkParams, extractJson, guardFacts, numbersIn } from './explainer/validate.js';
import { renderShots } from './explainer/clips.js';
import { getFrameRenderer, imagesOf } from './explainer/render.js';
import { mixCues, readWav, sfxBank, writeWav } from './explainer/sfx.js';
import { planCues } from '../web/explainer/cues.js';
import { THEMES, getTemplate } from '../web/explainer/catalog.js';

export const LAYOUTS = { pip: '卡片 + 说话人小窗', full: '整屏卡片，只留声音' };
export const CARD_BANNED = ['title', 'ending']; // 开场标题和片尾引导是整片用的，不适合插在口播中间
const MIN_CARD = 2.2;   // 最短停留，再短看不清
const MAX_CARD = 9;     // 一张卡片停太久会闷
const MIN_GAP = 1.2;    // 两张卡片之间至少露脸这么久，不然直接接上
const MAX_CARDS = 15;
const FADE = 0.2;
const round3 = (x) => Math.round(x * 1000) / 1000;

const mapOf = (v) => v.map || (v.kind === 'source' ? [{ source_id: v.id, start: 0, end: v.duration, out_start: 0 }] : []);

/** 成片里还留着的词：[{ source_id, i, w, s, e }]，s / e 是成片时间 */
export function spokenWords(v) {
  const out = [];
  for (const seg of mapOf(v)) {
    const src = session.videos.get(seg.source_id);
    if (!src?.words?.length) continue;
    const { fixes } = loadDraft(src).doc;
    src.words.forEach((w, i) => {
      const mid = (w.s + w.e) / 2;
      if (mid < seg.start || mid >= seg.end || fixes[i] === '') return;
      const s = Math.max(0, w.s - seg.start) + seg.out_start;
      out.push({ source_id: src.id, i, w: fixes[i] ?? w.w, s: round3(s), e: round3(Math.max(s, Math.min(seg.end, w.e) - seg.start + seg.out_start)) });
    });
  }
  return out.sort((a, b) => a.s - b.s);
}

/** 按句子编号，给模型挑"哪几句配卡片" */
export function sentencesOf(words) {
  const out = [];
  let cur = [];
  const flush = () => { if (cur.length) out.push({ a: cur[0], b: cur.at(-1), s: cur[0].s, e: cur.at(-1).e, text: joinTokens(cur.map((w) => w.w)) }); cur = []; };
  words.forEach((w, k) => {
    const prev = cur.at(-1);
    if (prev && (w.source_id !== prev.source_id || w.i < prev.i || w.s - prev.e > 0.8)) flush();
    cur.push(w);
    const len = cur.reduce((n, x) => n + [...x.w].length, 0);
    if (/[。！？!?；;]$/.test(w.w) || (/[，,、：:]$/.test(w.w) && len >= 8) || (len >= 28 && words[k + 1])) flush();
  });
  flush();
  return out;
}

/** 卡片换算到成片时间。返回 { placed: [{ ...item, start, end }], skipped: [{ item, reason }] } */
export function placeInserts(v, items) {
  const words = spokenWords(v);
  const said = numbersSaid(words);
  const lost = (list, have) => list?.some((n) => !have.has(n));
  const found = [];
  const skipped = [];
  for (const item of items) {
    const src = session.videos.get(item.source_id);
    if (!src?.words || wordsHash(src.words) !== item.words_hash) { skipped.push({ item, reason: '对应的文字稿已经换过' }); continue; }
    const hit = words.filter((w) => w.source_id === item.source_id && w.i >= item.word_a && w.i <= item.word_b);
    if (!hit.length) { skipped.push({ item, reason: '对应的那句话已经剪掉了' }); continue; }
    if (lost(item.facts, said) || lost(item.near, numbersSaid(hit))) { skipped.push({ item, reason: '口播里的数字改过或剪掉了，和卡片对不上' }); continue; }
    // 同一句被剪进来两次时只在第一次出现处放
    const run = [hit[0]];
    for (const w of hit.slice(1)) { if (w.i <= run.at(-1).i || w.s - run.at(-1).e > 3) break; run.push(w); }
    found.push({ ...item, start: Math.max(0, run[0].s - 0.1), end: Math.min(v.duration, Math.max(run.at(-1).e + 0.25, run[0].s + MIN_CARD), run[0].s + MAX_CARD) });
  }
  found.sort((a, b) => a.start - b.start);
  const placed = [];
  for (const c of found) {
    if (v.duration - c.start < 1.2) { skipped.push({ item: c, reason: '太靠近片尾，来不及看清' }); continue; }
    const prev = placed.at(-1);
    if (prev && c.start < prev.end + MIN_GAP) {
      // 离得太近就让前一张直接接到这一张，不在中间闪一下人脸
      if (c.start - prev.start >= MIN_CARD) prev.end = c.start;
      else { skipped.push({ item: c, reason: '和前一张卡片离得太近' }); continue; }
    }
    placed.push(c);
  }
  return { placed: placed.map((c) => ({ ...c, start: round3(c.start), end: round3(c.end) })), skipped };
}

/** 说话人小窗和卡片内容各放哪。返回画面比例（0~1） */
export function layoutOf(portrait, layout) {
  if (layout === 'full') return portrait
    ? { box: { left: 0.075, right: 0.925, top: 0.1, bottom: 0.78 }, scale: 1 }
    : { box: { left: 0.09, right: 0.91, top: 0.1, bottom: 0.8 }, scale: 1 };
  return portrait
    ? { box: { left: 0.06, right: 0.94, top: 0.05, bottom: 0.56 }, scale: 0.86, window: { x: 0.24, y: 0.585, w: 0.52, h: 0.22 } }
    : { box: { left: 0.05, right: 0.655, top: 0.07, bottom: 0.79 }, scale: 0.8, window: { x: 0.69, y: 0.17, w: 0.265, h: 0.56 } };
}

const even = (x) => Math.max(2, Math.round(x / 2) * 2);

function compositionOf(v, card, theme) {
  // 短边统一按 1080 画，再缩放到成片的大小；字号和版面在任何分辨率下都一样
  const k = 1080 / Math.min(v.width, v.height);
  const { box, scale } = layoutOf(v.height >= v.width, card.layout);
  return {
    width: even(v.width * k), height: even(v.height * k), theme, captions: false, box, scale, ...imagesOf([card]),
    shots: [{ template: card.template, params: card.params, narration: '', start: 0, end: Math.max(1 / 30, Math.round((card.end - card.start) * 30) / 30), audioStart: 0, audioDur: 0 }],
  };
}

/** 版面检查：小窗版放不下就换成整屏；整屏也放不下的不要。返回能用的卡片 */
export async function fitCards(v, cards, theme) {
  const renderer = getFrameRenderer();
  const words = spokenWords(v);
  const said = numbersSaid(words);
  const ok = [];
  const dropped = [];
  // 支持批量检查时只开 1 个离屏窗口，把所有卡片×布局一次测完
  let batchResults = null;
  const jobs = [];
  if (typeof renderer.inspectBatch === 'function' && cards.length) {
    for (const [ci, card] of cards.entries()) {
      for (const layout of (card.layout === 'pip' ? ['pip', 'full'] : ['full'])) {
        jobs.push({ ci, layout, composition: compositionOf(v, { ...card, layout, start: 0, end: 4 }, theme), times: [3] });
      }
    }
    batchResults = await renderer.inspectBatch({ items: jobs.map(({ composition, times }) => ({ composition, times })), signal: taskSignal() });
  }
  for (const [ci, card] of cards.entries()) {
    const tries = card.layout === 'pip' ? ['pip', 'full'] : ['full'];
    let fit = null;
    if (batchResults) {
      for (const layout of tries) {
        const idx = jobs.findIndex((j) => j.ci === ci && j.layout === layout);
        const [{ issues }] = batchResults[idx];
        if (!issues.length) { fit = layout; break; }
      }
    } else {
      for (const layout of tries) {
        const comp = compositionOf(v, { ...card, layout, start: 0, end: 4 }, theme);
        const [{ issues }] = await renderer.inspect({ composition: comp, times: [3], signal: taskSignal() });
        if (!issues.length) { fit = layout; break; }
      }
    }
    // facts：卡片上哪些数字是口播里说的；near：其中就在对应那句话里说的。之后数字改了、删了，这张卡片就不能再用。
    // 卡片原来记着的继续算数：只换布局时，不能把已经对不上的数字又当成没问题
    const shown = numbersOf(card.params);
    const here = numbersSaid(words.filter((w) => w.source_id === card.source_id && w.i >= card.word_a && w.i <= card.word_b));
    const known = (old, have) => shown.filter((n) => old?.includes(n) || have.has(n));
    if (fit) ok.push({ ...card, layout: fit, facts: known(card.facts, said), near: known(card.near, here) });
    else dropped.push(card);
  }
  return { ok, dropped };
}

function windowMask(w, h, file, ring) {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  const r = Math.round(Math.min(w, h) * 0.09);
  if (ring) {
    const lw = Math.max(2, Math.round(Math.min(w, h) * 0.012));
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = lw;
    ctx.beginPath(); ctx.roundRect(lw / 2, lw / 2, w - lw, h - lw, Math.max(0, r - lw / 2)); ctx.stroke();
  } else {
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.roundRect(0, 0, w, h, r); ctx.fill();
  }
  fs.writeFileSync(file, c.toBuffer('image/png'));
}

/** 一张卡片 + 小窗 → 和成片一样大小、一样帧率的一小段 */
async function buildClip(v, card, theme, dir, n, onProgress, plain) {
  const { files: [cardFile] } = await renderShots(getFrameRenderer(), compositionOf(v, card, theme), { onProgress });
  const out = path.join(dir, `clip_${n}.mp4`);
  const dur = card.end - card.start;
  const [W, H] = [v.width, v.height].map((x) => Math.floor(x / 2) * 2); // 和底图取偶的方向一致
  const fps = v.fps || 30;
  const base = `[0:V:0]scale=${W}:${H}:flags=lanczos,setsar=1,fps=${fps},tpad=stop_mode=clone:stop_duration=1`;
  const { window: win } = layoutOf(v.height >= v.width, card.layout);
  if (!win) {
    await run(ffmpegPath(), ['-y', '-v', 'error', '-i', cardFile, '-filter_complex', `${base}[o]`, '-map', '[o]', '-t', dur.toFixed(3), ...ENC_ARGS, '-an', out]);
    return out;
  }
  const w = even(win.w * W);
  const h = even(win.h * H);
  const mask = path.join(dir, `mask_${w}x${h}.png`);
  const ring = path.join(dir, `ring_${w}x${h}.png`);
  windowMask(w, h, mask, false);
  windowMask(w, h, ring, true);
  // 小窗取景：按小窗比例从原画面里裁，左右居中，竖直方向偏上（人脸通常在上半部分）
  const crop = `crop='min(iw,ih*${w}/${h})':'min(ih,iw*${h}/${w})':(iw-ow)/2:(ih-oh)*0.3`;
  await run(ffmpegPath(), [
    '-y', '-v', 'error', '-i', cardFile, '-ss', card.start.toFixed(3), '-t', (dur + 0.5).toFixed(3), '-i', v.path, '-loop', '1', '-i', mask, '-loop', '1', '-i', ring,
    '-filter_complex',
    `${base}[bg];[1:v]setpts=PTS-STARTPTS,${plain},${crop},scale=${w}:${h},setsar=1,fps=${fps},tpad=stop_mode=clone:stop_duration=1,format=rgba[face];[2:v]format=gray,fps=${fps}[m];[3:v]format=rgba,fps=${fps}[r];` +
    `[face][m]alphamerge[p];[p][r]overlay=0:0:format=auto[win];[bg][win]overlay=${Math.round(win.x * W)}:${Math.round(win.y * H)}[o]`,
    '-map', '[o]', '-t', dur.toFixed(3), ...ENC_ARGS, '-an', out,
  ]);
  return out;
}

/** 每张卡片的音效单独存成一小段（只有音效，不含人声），之后叠到原声上 */
async function sfxTracks(v, placed, level, dir) {
  if (level === 'off' || !v.hasAudio) return [];
  const cues = planCues(placed.map((c) => ({ template: c.template, params: c.params, start: c.start, end: c.end })), level);
  const out = [];
  for (const [n, c] of placed.entries()) {
    const mine = cues.filter((q) => q.t >= c.start && q.t < c.end).map((q) => ({ ...q, t: q.t - c.start }));
    if (!mine.length) continue;
    const wav = path.join(dir, `voice_${n}.wav`);
    await run(ffmpegPath(), ['-y', '-v', 'error', '-ss', c.start.toFixed(3), '-t', (c.end - c.start).toFixed(3), '-i', v.path, '-map', (await soundOf(v.path)).map, '-ac', '2', '-ar', '48000', '-af', fromStart(48000), '-c:a', 'pcm_s16le', wav]);
    const voice = readWav(wav);
    const mixed = Int16Array.from(voice);
    if (!mixCues(mixed, mine, { level, sounds: sfxBank() })) continue;
    for (let k = 0; k < mixed.length; k++) mixed[k] -= voice[k];
    const file = path.join(dir, `sfx_${n}.wav`);
    writeWav(file, mixed);
    out.push({ file, start: c.start });
  }
  return out;
}

/** 把卡片叠到视频上。画面时间轴不变，原声不动（只在上面加音效） */
export async function renderInserts(v, { theme, sfx, items }, outPath, { onStatus = () => {} } = {}) {
  const { placed, skipped } = placeInserts(v, items);
  if (!placed.length) throw Object.assign(new Error(`没有可以放的动画卡片：${[...new Set(skipped.map((s) => s.reason))].join('、') || '还没有选卡片'}`), { noCards: true });
  const dir = path.join(WORKSPACE, 'tmp', `inserts_${path.basename(outPath, '.mp4')}`);
  fs.mkdirSync(dir, { recursive: true });
  const plain = await plainPicture(v.path);
  try {
    const clips = [];
    for (const [n, card] of placed.entries()) {
      const label = (p) => onStatus(`画动画卡片 ${n + 1}/${placed.length}${p ? `（${Math.round(p * 100)}%）` : ''}…`);
      label(0);
      clips.push(await buildClip(v, card, theme, dir, n, label, plain));
    }
    onStatus('把卡片合进视频…');
    const tracks = await sfxTracks(v, placed, sfx, dir);
    const filters = [];
    let last = 'base';
    filters.push(`[0:V:0]${plain},setsar=1[base]`);
    placed.forEach((c, n) => {
      const d = c.end - c.start;
      const joinPrev = n > 0 && placed[n - 1].end >= c.start - 0.01; // 紧挨着的两张直接切，不露出底下的人脸
      const joinNext = placed[n + 1] && placed[n + 1].start <= c.end + 0.01;
      const fades = [joinPrev ? '' : `,fade=t=in:st=0:d=${FADE}:alpha=1`, joinNext ? '' : `,fade=t=out:st=${(d - FADE).toFixed(3)}:d=${FADE}:alpha=1`].join('');
      filters.push(`[${n + 1}:v]setpts=PTS-STARTPTS,format=yuva420p${fades},setpts=PTS+${c.start.toFixed(3)}/TB[c${n}]`);
      filters.push(`[${last}][c${n}]overlay=0:0:eof_action=pass[v${n}]`);
      last = `v${n}`;
    });
    if (tracks.length) {
      const at = clips.length + 1;
      filters.push(`[${(await soundOf(v.path)).map}]${fromStart(48000)},aformat=channel_layouts=stereo[voice]`);
      tracks.forEach((t, n) => filters.push(`[${at + n}:a]adelay=${Math.round(t.start * 1000)}:all=1[s${n}]`));
      filters.push(`[voice]${tracks.map((_, n) => `[s${n}]`).join('')}amix=inputs=${tracks.length + 1}:normalize=0:duration=first[a]`);
    }
    await run(ffmpegPath(), [
      '-y', '-v', 'error', '-i', v.path, ...clips.flatMap((f) => ['-i', f]), ...tracks.flatMap((t) => ['-i', t.file]),
      '-filter_complex', filters.join(';'), '-map', `[${last}]`,
      ...(tracks.length ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '192k'] : await keepAudio(v.path)),
      ...ENC_ARGS, '-movflags', '+faststart', outPath,
    ]);
    return { placed, skipped };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- 让模型挑哪几句配什么卡片 ----------
const PLAN_SYSTEM = `你是短视频编导，为一条口播视频挑出最值得配动画卡片的地方，并填好卡片内容。只输出 JSON：
{"theme":"主题名","keywords":["字幕里值得高亮的词"],"cards":[{"from":句子编号,"to":句子编号,"template":"模板id","params":{...},"layout":"pip 或 full"}]}

## 准则
- 只给有信息量的地方配：数字、对比、步骤、并列要点、专业名词、结论金句。寒暄、过渡、举例闲聊不配。
- 平均 10–15 秒最多一张，开头第一句留给真人露脸；每张对应 1–3 句、说 2–8 秒；两张卡片对应的句子不能重叠。
- 画面文字是口播的提炼，不是照抄；所有数字、人名、品牌都必须在口播原文里出现过，不能新编。
- layout 默认 pip（说话人缩成小窗）；一句话特别重、想强调时才用 full，整片最多 1/4 用 full。
- keywords 选 3–10 个口播里原样出现的短词（2–6 字），是观众最该记住的。

## 主题
${Object.entries(THEMES).map(([k, v]) => `- ${k}：${v}`).join('\n')}`;

/** 卡片文字里的数字都要在口播里出现过（步骤序号由模板自动画，不在参数里） */
function numbersOf({ image, ...params }) {
  const texts = [];
  const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') Object.values(x).forEach(walk); else if (x !== undefined) texts.push(String(x)); };
  walk(params);
  return [...numbersIn(texts.join(' '))];
}
const numbersSaid = (words) => numbersIn(joinTokens(words.map((w) => w.w)));

/** 校验一张卡片的画面参数。不合格返回 null，原因写进 notes */
export function checkCard(template, params, { source, images, label, notes }) {
  if (!getTemplate(template) || CARD_BANNED.includes(template)) { notes.push(`${label} 用了不能插在口播里的画面「${template}」，已去掉`); return null; }
  let ok = checkParams(template, params, label, notes, { images: images.map((x) => x.id) });
  if (ok) ok = guardFacts(template, ok, source, label, notes);
  if (!ok) { notes.push(`${label} 内容不完整或对不上口播，已去掉`); return null; }
  const known = numbersIn(source);
  const made = numbersOf(ok).filter((n) => !known.has(n));
  if (made.length) { notes.push(`${label} 出现了口播里没有的数字 ${made.join('、')}，已去掉`); return null; }
  return ok;
}

let seq = 0;
export const newCardId = () => `c${Date.now().toString(36)}${(seq++ % 1296).toString(36)}`;

export function anchorOf(a, b) {
  return { source_id: a.source_id, words_hash: wordsHash(session.videos.get(a.source_id).words), word_a: a.i, word_b: b.i };
}

/** 返回 { theme, cards: [卡片], keywords, notes } */
export async function planInserts(v, { instruction = '', theme, count, images = [] } = {}) {
  const words = spokenWords(v);
  const list = sentencesOf(words);
  if (!list.length) throw new Error('这条视频没有识别到说话内容，不知道卡片该配哪一句');
  const max = Math.min(MAX_CARDS, Number(count) > 0 ? Math.round(Number(count)) : Math.max(1, Math.ceil(v.duration / 10)));
  const source = `${list.map((s) => s.text).join('\n')}\n${instruction}`;
  const ask = [
    `画幅：${v.height >= v.width ? '竖屏' : '横屏'}，时长 ${v.duration.toFixed(0)} 秒，最多 ${max} 张卡片${Number(count) > 0 ? '（用户指定的数量，尽量给足）' : ''}`,
    theme ? `主题指定为 ${theme}` : '主题按内容气质选一个',
    instruction ? `用户的要求（优先满足）：${instruction}` : '',
    images.length ? `用户提供的图片：${images.map((i) => `${i.id}（${i.name}）`).join('、')}，说到对应内容时用 image_focus 展示` : '用户没有提供图片，不要用 image_focus',
    `## 口播（编号 | 秒 | 内容）\n${list.map((s, i) => `${i + 1} | ${s.s.toFixed(1)}–${s.e.toFixed(1)} | ${s.text}`).join('\n')}`,
    `## 模板目录（不要用 ${CARD_BANNED.join('、')}）\n${catalogText({ withImages: images.length > 0, except: CARD_BANNED })}`,
  ].filter(Boolean).join('\n');
  const messages = [{ role: 'system', content: PLAN_SYSTEM }, { role: 'user', content: ask }];
  let notes = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await chat({ messages, json: true, temperature: 0.4, timeoutMs: 120_000 });
    const raw = extractJson(r.text);
    notes = [];
    const cards = [];
    let lastTo = 0;
    const wanted = (Array.isArray(raw?.cards) ? raw.cards : []).filter((c) => c && typeof c === 'object').sort((a, b) => Number(a.from) - Number(b.from));
    for (const c of wanted) {
      const label = `第 ${cards.length + 1} 张卡片`;
      const from = Number(c.from);
      const to = Math.min(list.length, Number(c.to ?? c.from));
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || from > list.length) { notes.push(`${label} 对应的句子编号不对，已去掉`); continue; }
      if (from <= lastTo || cards.length >= max) continue;
      const a = list[from - 1].a;
      let end = to;
      while (list[end - 1].b.source_id !== a.source_id || list[end - 1].b.i < a.i) end--; // 不跨素材
      const params = checkCard(c.template, c.params, { source, images, label, notes });
      if (!params) continue;
      cards.push({ id: newCardId(), ...anchorOf(a, list[end - 1].b), template: c.template, params, layout: c.layout === 'full' ? 'full' : 'pip' });
      lastTo = to;
    }
    if (cards.length) {
      return { theme: theme || (Object.hasOwn(THEMES, raw.theme) ? raw.theme : 'clean'), cards, keywords: Array.isArray(raw.keywords) ? raw.keywords.map(String) : [], notes };
    }
    messages.push({ role: 'assistant', content: r.text.slice(0, 4000) }, { role: 'user', content: `没有一张能用：${notes.slice(0, 6).join('；') || '没有按格式输出 cards'}。请重新输出完整 JSON。` });
  }
  throw new Error(`没能为这条口播设计出合适的卡片：${notes.slice(0, 3).join('；') || '模型两次都没按格式输出'}。可以直接说"在讲到 XX 的地方放一张 XX"`);
}

/** 卡片对应的那句话（给 AI 和界面看） */
export function cardText(item) {
  const src = session.videos.get(item.source_id);
  if (!src?.words) return '';
  const { fixes } = loadDraft(src).doc;
  return joinTokens(src.words.slice(item.word_a, item.word_b + 1).map((w, k) => fixes[item.word_a + k] ?? w.w));
}
/** 卡片画面上的主要文字 */
export function cardTitle({ template, params }) {
  const p = params || {};
  return String(p.heading || p.value || p.word || p.term || p.quote || p.question || p.caption || (p.percent !== undefined ? `${p.percent}%` : '') || p.fact || (p.left_title && `${p.left_title} vs ${p.right_title}`) || p.messages?.[0]?.text || getTemplate(template)?.name || '');
}
