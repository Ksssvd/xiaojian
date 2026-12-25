// 把词级转写渲染成字幕 PNG 序列 + ffconcat 时间轴（配合 ffmpeg overlay 烧进视频）。
// 原 py/render_subs.py 的 Node 版：Mac 应用里不带 Python，用 @napi-rs/canvas 画字。
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { SUBTITLE_STYLES } from '../web/subtitleStyles.js';
import { gapBetween } from '../web/words.js';
import { throwIfStopped } from './task.js';

const FONT_CANDIDATES = [
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/Hiragino Sans GB.ttc',
  '/System/Library/Fonts/STHeiti Medium.ttc',
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
];
const FONT_ALIAS = 'XiaojianSub';
let fontReady = false;

function ensureFont() {
  if (fontReady) return;
  const list = (process.env.SUB_FONT ? [process.env.SUB_FONT] : []).concat(FONT_CANDIDATES);
  for (const p of list) {
    if (fs.existsSync(p) && GlobalFonts.registerFromPath(p, FONT_ALIAS)) {
      fontReady = true;
      return;
    }
  }
  throw new Error('找不到可用中文字体，请设置 SUB_FONT 环境变量');
}

// CJK 每字算 1，纯 ASCII 词整体算 2（视觉宽度近似）
export function displayLen(token) {
  return /^[\x00-\x7f]*$/.test(token) ? 2 : [...token].length;
}

/** 把原始时间轴的词映射到成片时间轴，剪掉的词丢弃；保证每条结果 0 <= s <= e */
export function remapWords(words, segments) {
  const out = [];
  for (const seg of segments) {
    for (const w of words) {
      const mid = (w.s + w.e) / 2;
      if (seg.start <= mid && mid < seg.end) {
        const s = Math.max(0, w.s - seg.start) + seg.out_start;
        const e = Math.max(s, Math.min(seg.end, w.e) - seg.start + seg.out_start);
        out.push({ w: w.w, s: Math.round(s * 1000) / 1000, e: Math.round(e * 1000) / 1000 });
      }
    }
  }
  return out.sort((a, b) => a.s - b.s);
}

/** 中文直接连，英文词之间加空格 */
export function joinTokens(tokens) {
  let out = '';
  let prev = '';
  for (const t of tokens) {
    out += gapBetween(prev, t, out) + t;
    prev = t;
  }
  return out;
}

const HARD_END = /[。！？!?；;…]$/;
const SOFT_END = /[，,、：:]$/;
const NO_HEAD = /^[的了着地得吗呢吧啊嘛呀们者员官性化率]/; // 不适合放在一行开头的字

/** 字幕显示用的文字：去掉行尾的逗号句号，中间的换成空格；小数点、千分位不动 */
export function tidyCaption(text) {
  return text
    .replace(/(?<![\dA-Za-z])[.,]|[.,](?![\dA-Za-z])|[，。；;]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s、：:]+$/, '')
    .trim();
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
// 系统词典里没有、会被拆成两半的常见词
const EXTRA_WORDS = new Set(['剪辑', '剪映', '口播', '导出', '涨粉', '带货', '博主', '网感', '完播', '出片', '成片', '文案', '选题', '转写']);
/** 哪些词后面正好是一个完整词语的结尾（识别结果常把"面试官"切成"面试|官"，不能在中间断行） */
function wordEnds(list) {
  const ends = new Set();
  let pos = 0;
  let before = '';
  for (const g of segmenter.segment(list.map((x) => x.w).join(''))) {
    if (EXTRA_WORDS.has(before + g.segment)) ends.delete(pos);
    ends.add((pos = g.index + g.segment.length));
    before = g.segment;
  }
  let at = 0;
  return list.map((x) => ends.has((at += x.w.length)));
}

/**
 * 词 → 字幕条。先按句末标点和停顿断，再按逗号断，最后才按宽度断。
 * measure(文字) 返回宽度，maxWidth 是一行能放的宽度；不传时按字数算（中文 1、英文词 2）。
 * 小数、百分号这类连着的数字不会被拆到两条。
 */
export function chunkWords(words, maxChars, maxGap, { measure, maxWidth } = {}) {
  const limit = maxWidth ?? maxChars;
  const size = measure ? (list) => measure(tidyCaption(joinTokens(list.map((x) => x.w)))) : (list) => list.reduce((n, x) => n + displayLen(x.w), 0);
  const glued = (a, b) => /[\d.]$/.test(a.w) && /^[\d.%％]/.test(b.w);

  // 1. 断句：句末标点 / 停顿必断；逗号处，前面已经有 4 个字以上才断，避免碎行
  const clauses = [];
  let cur = [];
  words.forEach((w, i) => {
    if (cur.length && w.s - cur[cur.length - 1].e > maxGap) { clauses.push(cur); cur = []; }
    cur.push(w);
    const next = words[i + 1];
    if (next && glued(w, next)) return;
    const chars = [...joinTokens(cur.map((x) => x.w))].length;
    if (HARD_END.test(w.w) || (SOFT_END.test(w.w) && chars > 4) || (SOFT_END.test(w.w) && next && size([...cur, next]) > limit)) { clauses.push(cur); cur = []; }
  });
  if (cur.length) clauses.push(cur);

  // 2. 一句放不下再按宽度断，各行尽量一样长，不留一两个字的尾巴
  const chunks = [];
  for (const clause of clauses) {
    let rest = clause;
    let ends = wordEnds(clause);
    while (rest.length) {
      const total = size(rest);
      if (total <= limit) { chunks.push(rest); break; }
      const target = total / Math.ceil(total / limit);
      let best = 1;
      let bestCost = Infinity;
      for (let k = 1; k < rest.length; k++) {
        const width = size(rest.slice(0, k));
        if (width > limit && k > 1) break;
        let cost = Math.abs(width - target) / limit;
        if (glued(rest[k - 1], rest[k])) cost += 10;
        if (NO_HEAD.test(rest[k].w)) cost += 0.5;
        if (!ends[k - 1]) cost += 0.6;
        if (/^[一二两三几这那每]$/.test(rest[k - 1].w)) cost += 0.4; // "一|套"、"这|些"
        if (cost < bestCost) { bestCost = cost; best = k; }
      }
      chunks.push(rest.slice(0, best));
      rest = rest.slice(best);
      ends = ends.slice(best);
    }
  }
  return chunks.map((c) => ({
    text: tidyCaption(joinTokens(c.map((x) => x.w))),
    s: c[0].s,
    e: Math.max(c[c.length - 1].e, c[0].s + 0.3), // 至少显示 0.3s
  })).filter((c) => c.text);
}

const SHRINK = 1.6; // 单个词超出一行不到这么多倍时，整条缩小字号，不把单词切开
/** 缩小也放不下的单个词（网址、长串数字）拆成几截，时间按字数分 */
function splitLongWords(words, measure, maxWidth) {
  return words.flatMap((w) => {
    const total = measure(w.w);
    if (total <= maxWidth * SHRINK) return [w];
    const chars = [...w.w];
    const per = Math.ceil(chars.length / Math.ceil(total / maxWidth));
    const out = [];
    for (let i = 0; i < chars.length; i += per) {
      const k = Math.min(chars.length, i + per);
      const at = (n) => w.s + ((w.e - w.s) * n) / chars.length;
      out.push({ w: chars.slice(i, k).join(''), s: at(i), e: at(k) });
    }
    return out;
  });
}

const SAFE_WIDTH = 0.88; // 字幕最宽占画面 88%
let measureCtx = null;
const fontOf = (st, scale = 1) => `${Math.round(st.font_size * scale)}px ${FONT_ALIAS}`;
/** 一行字幕按重点词切成几截：[{ text, on, width }]，on 表示是重点词 */
function runsOf(ctx, text, st) {
  const shown = st.uppercase ? text.toUpperCase() : text;
  const runs = [];
  let at = 0;
  const put = (t, on) => {
    if (!t) return;
    ctx.font = fontOf(st, on ? st.big : 1);
    runs.push({ text: t, on, width: ctx.measureText(t).width });
  };
  if (st.keyword_re) {
    for (const m of shown.matchAll(st.keyword_re)) {
      put(shown.slice(at, m.index), false);
      put(m[0], true);
      at = m.index + m[0].length;
    }
  }
  put(shown.slice(at), false);
  return runs;
}
function measurer(st) {
  ensureFont();
  measureCtx = measureCtx || createCanvas(8, 8).getContext('2d');
  // 描边向外多出约 1/6 字号；带底框的左右各留半个字
  return (text) => runsOf(measureCtx, text, st).reduce((n, r) => n + r.width, 0) + st.font_size * (st.box ? 1 : 1 / 6);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// 没指定重点词时自动挑：带单位的数字、两个字母以上的英文词
const AUTO_KEYWORDS = '\\d[\\d.,:]*(?:%|％|倍|万|亿|千|百|元|块|秒|分钟|小时|天|年|月|个|条|步|次|人|岁|斤|公里)*|[A-Za-z][A-Za-z0-9+.-]*[A-Za-z0-9+]';

export function subtitleStyle(vh, style) {
  const given = Object.fromEntries(Object.entries(style || {}).filter(([, v]) => v !== undefined && v !== null));
  const preset = Object.hasOwn(SUBTITLE_STYLES, given.preset) ? SUBTITLE_STYLES[given.preset] : SUBTITLE_STYLES.classic;
  const { size, name, desc, ...look } = preset;
  const merged = { stroke_color: '#000000', y_ratio: 0.85, uppercase: true, max_gap: 0.6, big: 1, weight: 0, ...look, font_size: vh * size, ...given };
  const num = (x, min, max, dflt) => (Number.isFinite(Number(x)) ? Math.min(max, Math.max(min, Number(x))) : dflt);
  merged.font_size = Math.floor(num(merged.font_size, 8, vh * 0.3, vh * size));
  merged.y_ratio = num(merged.y_ratio, 0.05, 0.97, preset.y_ratio ?? 0.85);
  merged.max_chars = num(merged.max_chars, 2, 60, preset.max_chars);
  const words = (Array.isArray(merged.keywords) ? merged.keywords : []).map((k) => tidyCaption(String(k)).trim()).filter(Boolean).slice(0, 60);
  const src = words.length ? words.sort((x, y) => y.length - x.length).map((k) => (/^[一二两三四五六七八九十]/.test(k) ? '(?<!第)' : '') + [...k.replace(/\s/g, '')].map(escapeRe).join('\\s*')).join('|') : preset.auto ? AUTO_KEYWORDS : '';
  merged.keyword_re = src ? new RegExp(src, 'gi') : null;
  return merged;
}

/** 换字幕样式：字号、颜色用新样式自己的。重点词只在会变色的样式里用，换成纯色样式时先收着，换回来还在 */
export function switchStyle(old = {}, preset) {
  if (preset === (old.preset || 'classic')) return old;
  const words = old.keywords || old.spare_keywords;
  return { preset, ...(words ? { [SUBTITLE_STYLES[preset]?.auto ? 'keywords' : 'spare_keywords']: words } : {}) };
}

/** 重点词要在口播里原样出现才算数，返回 { used, unknown } */
export function checkKeywords(words, keywords) {
  const text = tidyCaption(joinTokens(words.map((w) => w.w))).replace(/\s/g, '').toUpperCase();
  const list = [...new Set((Array.isArray(keywords) ? keywords : []).map((k) => String(k).trim()).filter(Boolean))];
  const has = (k) => { const t = tidyCaption(k).replace(/\s/g, '').toUpperCase(); return t && text.includes(t); };
  return { used: list.filter(has), unknown: list.filter((k) => !has(k)) };
}

/** 词（成片时间轴）→ 最终字幕条 [{ text, s, e }]，首尾相接不重叠。烧字幕和导出字幕文件共用 */
export function buildCaptions(words, { video_w, video_h, duration, style }) {
  const st = subtitleStyle(video_h, style);
  const measure = measurer(st);
  const hard = video_w * SAFE_WIDTH;
  const maxWidth = Math.min(hard, st.max_chars * st.font_size + st.font_size * (st.box ? 1 : 1 / 6));
  const chunks = chunkWords(splitLongWords(words, measure, hard), st.max_chars, st.max_gap, { measure, maxWidth });
  const out = [];
  let cursor = 0;
  chunks.forEach((c, i) => {
    const start = Math.max(c.s, cursor);
    if (start >= duration - 0.01) return;
    // 结束时间不得越过下一条字幕起点和视频总时长，防止快语速逐字字幕不断向后顺延漂移
    const nextStart = i + 1 < chunks.length ? chunks[i + 1].s : duration;
    const end = Math.min(c.e, duration, Math.max(start + 0.04, nextStart));
    cursor = Math.max(start + 0.04, end);
    out.push({ text: c.text, s: start, e: cursor });
  });
  return out;
}

/** 字幕条 → SRT 文本（通用字幕格式） */
export function toSrt(captions) {
  const t = (x) => {
    const ms = Math.max(0, Math.round(x * 1000));
    const p = (n, k = 2) => String(n).padStart(k, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  return `${captions.map((c, i) => `${i + 1}\n${t(c.s)} --> ${t(c.e)}\n${c.text}\n`).join('\n')}`;
}

function renderChunkPng(text, file, vw, vh, style) {
  const canvas = createCanvas(vw, vh);
  const ctx = canvas.getContext('2d');
  const over = measurer(style)(text) / (vw * SAFE_WIDTH);
  if (over > 1) style = { ...style, font_size: Math.floor(style.font_size / over) }; // 只有一个长单词的那条会用到
  const size = style.font_size;
  const runs = runsOf(ctx, text, style);
  const total = runs.reduce((n, r) => n + r.width, 0);
  // 加了底框、放大的重点词，都不能超出画面
  const half = (size * (style.box ? 1.5 : 1.3)) / 2;
  const y = Math.min(vh - half, Math.max(half, Math.round(vh * style.y_ratio)));
  if (style.box) {
    ctx.fillStyle = style.box;
    ctx.beginPath();
    ctx.roundRect(vw / 2 - total / 2 - size * 0.5, y - size * 0.75, total + size, size * 1.5, size * 0.3);
    ctx.fill();
  }
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const draw = (paint) => {
    let x = vw / 2 - total / 2;
    for (const r of runs) { ctx.font = fontOf(style, r.on ? style.big : 1); paint(r, x); x += r.width; }
  };
  // 先画完所有描边再填字，后一个字的描边不会压到前一个字
  if (style.stroke > 0) {
    ctx.strokeStyle = style.stroke_color;
    ctx.lineWidth = Math.max(2, Math.floor(size * style.stroke)) * 2;
    draw((r, x) => ctx.strokeText(r.text, x, y));
  }
  draw((r, x) => {
    ctx.fillStyle = r.on ? style.highlight : style.color;
    if (style.weight) { ctx.strokeStyle = ctx.fillStyle; ctx.lineWidth = size * 0.035; ctx.strokeText(r.text, x, y); } // 系统字体没有更粗的一档，描一圈同色边加粗
    ctx.fillText(r.text, x, y);
  });
  fs.writeFileSync(file, canvas.toBuffer('image/png'));
}

/**
 * job: { words, segments, duration, video_w, video_h, out_dir, style }
 * 返回 { chunks, ffconcat }。一条一条画，中间让出来，点停止马上就停
 */
export async function renderSubs(job) {
  ensureFont();
  const vw = job.video_w;
  const vh = job.video_h;
  const style = subtitleStyle(vh, job.style);
  const outDir = job.out_dir;
  fs.mkdirSync(outDir, { recursive: true });
  const captions = buildCaptions(remapWords(job.words, job.segments), { video_w: vw, video_h: vh, duration: job.duration, style });

  fs.writeFileSync(path.join(outDir, 'gap.png'), createCanvas(vw, vh).toBuffer('image/png'));
  const lines = ['ffconcat version 1.0'];
  const ms = (x) => Math.round(x * 1000) / 1000;
  let cursor = 0;
  for (const [i, c] of captions.entries()) {
    await new Promise((r) => { setImmediate(r); });
    throwIfStopped();
    // 每条都按绝对时间算：很短的空隙并进这一条，不能直接丢掉，不然后面的字幕会越来越提前
    const start = c.s > cursor + 0.01 ? ms(c.s) : cursor;
    if (start > cursor) lines.push("file 'gap.png'", `duration ${(start - cursor).toFixed(3)}`);
    const png = `c${String(i).padStart(4, '0')}.png`;
    renderChunkPng(c.text, path.join(outDir, png), vw, vh, style);
    lines.push(`file '${png}'`, `duration ${(ms(c.e) - start).toFixed(3)}`);
    cursor = ms(c.e);
  }
  // 补齐尾部 + concat demuxer 末条 duration 兼容
  if (job.duration > cursor) lines.push("file 'gap.png'", `duration ${(job.duration - cursor).toFixed(3)}`);
  lines.push("file 'gap.png'", 'duration 0.1');

  const ffconcat = path.join(outDir, 'subs.ffconcat');
  fs.writeFileSync(ffconcat, lines.join('\n') + '\n');
  return { chunks: captions.length, ffconcat };
}
