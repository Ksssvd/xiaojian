// 剪辑稿 → 保留片段的唯一换算函数。浏览器（试看跳播、时长统计）和 Node（出片、字幕）共用这一份，
// 保证"页面上看到的"和"真正剪出来的"是同一套切点。
//
// 剪辑稿 doc：
//   cutWords  被删掉的词序号（升序）
//   cutGaps   被压缩的停顿序号：i 表示第 i 个词后面的空隙，-1 表示片头（第一个词之前）
//   keepGaps  即使旁边的词删了也完整保留的停顿（里面有声音但没识别出字）
//   keepSpans 停顿里点名留下的画面 [{ start, end }]，停顿压掉、旁边的词删了也照留，一秒不多一秒不少
//   pads      单独定过长短的气口 [{ i, after, before }]：第 i 处停顿里，前一句尾后、后一句头前各留几秒；
//             null 或没列出的按 pace 来。换 pace 时普通停顿的一起作废，留着画面的那几处不动
//   pace      气口松紧：tight 紧凑 / natural 自然 / relaxed 舒缓
//   fixes     { 词序号: 新字 }，只改字幕，不动声音
//
// 只剪一条素材的成片，全部由剪辑稿经 compileEdl 换算出来（首剪、试看、改字、微调、在成片上再剪都一样）。
// 按时间点名的片段，只在 docFromSegments 里分一次“气口”还是“点名的画面”并记进稿子，别处不再猜。
//
// words: [{ w, s, e }]，按时间升序；所有时间都是素材原始时间轴上的秒。

/** 压缩一处停顿后，前一句尾音和后一句开头各留多少秒 */
export const PACES = {
  tight: { name: '紧凑', after: 0.05, before: 0.04 },
  natural: { name: '自然', after: 0.15, before: 0.1 },
  relaxed: { name: '舒缓', after: 0.28, before: 0.17 },
};
export const DEFAULT_PACE = 'natural';

const FRAME = 0.034; // 一帧
const BREATH = 0.5;   // 连着说话、不超过这么长的留白算气口；更长的，或不挨着话单独点的一段，算点名留的画面

const r3 = (x) => Math.round(x * 1000) / 1000;

export function emptyDoc() {
  return { cutWords: [], cutGaps: [], keepGaps: [], keepSpans: [], pads: [], pace: DEFAULT_PACE, fixes: {} };
}

/** 排好序，重叠的（或相隔不到 near 秒的）并在一起，类型不对的去掉 */
function mergeSpans(list, near = 0) {
  const out = [];
  for (const s of list.map((x) => ({ start: r3(Number(x?.start)), end: r3(Number(x?.end)) })).filter((x) => x.start >= 0 && x.end > x.start && x.end < Infinity).sort((a, b) => a.start - b.start)) {
    const prev = out.at(-1);
    if (prev && s.start <= prev.end + near) prev.end = Math.max(prev.end, s.end); else out.push(s);
  }
  return out;
}

/** 清洗外来的剪辑稿：去掉越界 / 重复 / 类型不对的内容 */
export function normalizeDoc(doc, wordCount) {
  const ints = (list, min, max) => [...new Set((Array.isArray(list) ? list : []).filter((x) => Number.isInteger(x) && x >= min && x <= max))].sort((a, b) => a - b);
  const fixes = {};
  for (const [k, v] of Object.entries(doc?.fixes && typeof doc.fixes === 'object' ? doc.fixes : {})) {
    const i = Number(k);
    if (Number.isInteger(i) && i >= 0 && i < wordCount && typeof v === 'string') fixes[i] = v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60);
  }
  const keepGaps = ints(doc?.keepGaps, -1, wordCount - 1);
  const sec = (x) => (Number.isFinite(x) && x >= 0 ? r3(x) : null);
  const pads = new Map((Array.isArray(doc?.pads) ? doc.pads : []).filter((p) => Number.isInteger(p?.i) && p.i >= -1 && p.i < wordCount).map((p) => [p.i, { i: p.i, after: sec(p.after), before: sec(p.before) }]));
  return {
    cutWords: ints(doc?.cutWords, 0, wordCount - 1),
    cutGaps: ints(doc?.cutGaps, -1, wordCount - 1).filter((i) => !keepGaps.includes(i)),
    keepGaps,
    keepSpans: mergeSpans(Array.isArray(doc?.keepSpans) ? doc.keepSpans : []),
    pads: [...pads.values()].filter((p) => p.after !== null || p.before !== null).sort((a, b) => a.i - b.i),
    pace: Object.hasOwn(PACES, doc?.pace) ? doc.pace : DEFAULT_PACE,
    fixes,
  };
}

/** 第 i 个停顿的起止（-1 = 片头） */
export function gapRange(words, i, duration) {
  const start = i < 0 ? 0 : words[i].e;
  const end = i + 1 < words.length ? words[i + 1].s : Math.max(duration, start);
  return { start, end: Math.max(start, end) };
}

/** 一处停顿压短后，按气口松紧前后各留多少秒。留白最多各占一半，绝不伸进相邻的词 */
function autoPads(g, pace, bothSides) {
  const half = (g.end - g.start) / (bothSides ? 2 : 1);
  return { after: Math.min(pace.after, half), before: Math.min(pace.before, half) };
}

/** 剪辑稿 → 保留片段 [{ start, end }] */
export function compileEdl(words, doc, duration) {
  const n = words.length;
  if (!n) return duration > 0 ? [{ start: 0, end: r3(duration) }] : [];
  const cut = new Set(doc.cutWords);
  const gaps = new Set(doc.cutGaps);
  const whole = new Set(doc.keepGaps);
  const pads = new Map((doc.pads || []).map((p) => [p.i, p]));
  const pace = PACES[doc.pace] || PACES[DEFAULT_PACE];
  const segs = [];
  for (let i = -1; i < n; i++) {
    const before = i >= 0 && !cut.has(i); // 停顿前面那个词还在
    const after = i + 1 < n && !cut.has(i + 1);
    if (before) segs.push({ start: words[i].s, end: words[i].e });
    const g = gapRange(words, i, duration);
    if (whole.has(i) || (!gaps.has(i) && (before || i < 0) && (after || i + 1 >= n))) { segs.push(g); continue; }
    const auto = autoPads(g, pace, i >= 0 && i + 1 < n);
    const own = pads.get(i);
    if (before) segs.push({ start: g.start, end: Math.min(g.end, g.start + (own?.after ?? auto.after)) });
    if (after) segs.push({ start: Math.max(g.start, g.end - (own?.before ?? auto.before)), end: g.end });
  }
  segs.push(...(doc.keepSpans || []));
  segs.sort((a, b) => a.start - b.start || a.end - b.end);
  // 挨得太近（不到一帧）的两段并成一段，避免无意义的刀口
  const out = [];
  for (const s of segs) {
    const a = Math.max(0, s.start);
    const b = Math.min(Math.max(duration, 0), s.end);
    const prev = out[out.length - 1];
    if (prev && a - prev.end < FRAME) prev.end = Math.max(prev.end, b);
    else if (b - a > 0) out.push({ start: a, end: b });
  }
  // 再短的片段也可能是用户特意留的一个字，不能丢；出片时至少占一帧
  return out.filter((s) => s.end - s.start > 0.002).map((s) => ({ start: r3(s.start), end: r3(s.end) }));
}

/** 一段剪出来是多少帧：向上取整，不吃掉片段结尾 */
export const framesOf = (s, fps) => Math.max(1, Math.ceil((s.end - s.start) * fps - 0.01));
/** 剪出来的文件实际多长（每段都凑成整帧） */
export const fileDuration = (segs, fps) => segs.reduce((n, s) => n + framesOf(s, fps), 0) / fps;

export function edlDuration(segs) {
  return segs.reduce((n, s) => n + (s.end - s.start), 0);
}

/**
 * 反过来：按时间点名的片段 → 剪辑稿。
 * 词按中点判断（一半以上被剪掉算删除）。停顿里：
 *   连着保留的词、不超过半秒的 → 气口，记下长短，之后仍归“句间停顿”管；
 *   更长的，或不挨着词单独点的 → 点名留的画面，边界照给，这处停顿里不再自动加留白；
 *   没点到的 → 记成压缩。旁边的词以后加回来，也只加回那个词，不把没点的画面带回来。
 * base：在一份旧稿剪出的成片上再剪时传它，它点名过的画面（keepSpans）继续算点名的。
 */
export function docFromSegments(words, segments, duration, base = {}) {
  const n = words.length;
  const segs = mergeSpans(segments, FRAME);
  const named = base.keepSpans || [];
  const pace = PACES[base.pace] || PACES[DEFAULT_PACE];
  let k = 0;
  const kept = words.map((w) => {
    const mid = (w.s + w.e) / 2;
    while (k < segs.length && segs[k].end <= mid) k++;
    return k < segs.length && segs[k].start <= mid;
  });
  const cutGaps = [];
  const keepSpans = [];
  const pads = [];
  k = 0;
  for (let i = -1; i < n; i++) {
    const g = gapRange(words, i, duration);
    const len = g.end - g.start;
    if (len < 0.002) continue;
    while (k < segs.length && segs[k].end <= g.start) k++;
    const parts = [];
    for (let j = k; j < segs.length && segs[j].start < g.end; j++) {
      const s = segs[j];
      parts.push({ start: Math.max(s.start, g.start), end: Math.min(s.end, g.end), left: i >= 0 && s.start < g.start - 0.02, right: i + 1 < n && s.end > g.end + 0.02 });
    }
    const before = i >= 0 && kept[i];
    const after = i + 1 < n && kept[i + 1];
    const open = (before || i < 0) && (after || i + 1 >= n);
    const full = len - parts.reduce((t, p) => t + p.end - p.start, 0) <= 0.06 || (open && len < 0.12);
    if (open && full) continue;
    if (!full && len >= 0.12) cutGaps.push(i);
    const spans = [];
    const own = { i, after: null, before: null };
    for (const p of parts) {
      const size = p.end - p.start;
      for (const s of named) if (s.start < p.end && s.end > p.start) spans.push({ start: Math.max(s.start, p.start), end: Math.min(s.end, p.end) });
      if ((!p.left && !p.right) || size > BREATH) { spans.push(p); continue; }
      if (p.left && before) own.after = size;
      if (p.right && after) own.before = size;
    }
    if (spans.length) {
      keepSpans.push(...spans);
      if (before) own.after ??= 0;
      if (after) own.before ??= 0;
    } else {
      const auto = autoPads(g, pace, i >= 0 && i + 1 < n);
      if (own.after <= auto.after + FRAME) own.after = null; // 比平时的气口还短：照平时的留，不切得太紧
      if (own.before <= auto.before + FRAME) own.before = null;
    }
    pads.push(own);
  }
  return normalizeDoc({ cutWords: words.map((_, i) => i).filter((i) => !kept[i]), cutGaps, keepSpans, pads, pace: base.pace, fixes: base.fixes }, n);
}

// ---------- 改稿子：文字稿页和 AI 微调共用 ----------
const setHas = (list, values, on) => {
  const s = new Set(list);
  for (const v of values) if (on) s.add(v); else s.delete(v);
  return [...s].sort((a, b) => a - b);
};
const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, k) => a + k);

/** 换气口松紧。留着画面的停顿边界是点名给的，不跟着变 */
export function withPace(doc, words, duration, pace) {
  return { ...doc, pace, pads: (doc.pads || []).filter((p) => spansIn(doc, gapRange(words, p.i, duration)).length) };
}
/** 这几处停顿里单独留过的画面、单独定过的气口都不要了 */
export function clearGaps(doc, words, duration, gaps) {
  const off = new Set(gaps);
  const keepSpans = gaps.reduce((list, i) => { const g = gapRange(words, i, duration); return list.length ? cutSpans(list, g.start, g.end) : list; }, doc.keepSpans || []);
  return { ...doc, keepSpans, pads: (doc.pads || []).filter((p) => !off.has(p.i)) };
}
/** 删掉（on）/ 恢复第 a 到 b 个词。整段恢复时段内的停顿也一起恢复，听到的就是原样 */
export function cutWordRange(doc, words, duration, a, b, on) {
  const inner = range(a, b - 1);
  const d = { ...clearGaps(doc, words, duration, inner), cutWords: setHas(doc.cutWords, range(a, b), on) };
  if (!on) return { ...d, cutGaps: setHas(d.cutGaps, inner, false) };
  // 两边的话都删了，中间单独留下的停顿也一起删，不留孤零零一段杂音
  const cut = new Set(d.cutWords);
  return { ...d, keepGaps: setHas(d.keepGaps, range(a - 1, b).filter((i) => cut.has(i) && cut.has(i + 1)), false) };
}
/** 压缩（on）/ 恢复一处停顿。旁边的字删掉时停顿会跟着没，想单独留下要记进 keepGaps */
export function cutPause(doc, words, duration, i, on) {
  const alone = doc.cutWords.includes(i) || doc.cutWords.includes(i + 1);
  return { ...clearGaps(doc, words, duration, [i]), keepGaps: setHas(doc.keepGaps, [i], alone && !on), cutGaps: setHas(doc.cutGaps, [i], on && !alone) };
}

/** 这处停顿里点名留下了哪几段 */
export const spansIn = (doc, g) => (doc.keepSpans || []).filter((s) => s.start < g.end - 0.002 && s.end > g.start + 0.002);

/** 从点名留下的画面里扣掉 a 到 b 这段 */
export const cutSpans = (spans, a, b) => mergeSpans((spans || []).flatMap((s) => [{ start: s.start, end: Math.min(s.end, a) }, { start: Math.max(s.start, b), end: s.end }]));

/** 两份剪辑稿剪出来的内容是否一样（不比较改错字，错字只影响字幕） */
export function sameCut(a, b) {
  const key = (d) => JSON.stringify([d?.cutWords || [], d?.cutGaps || [], d?.keepGaps || [], d?.keepSpans || [], d?.pads || [], d?.pace || DEFAULT_PACE]);
  return key(a) === key(b);
}

/** 片段是否按原顺序、互不重叠（只有这种才能对应到一份剪辑稿） */
export function isLinear(segments) {
  for (let i = 1; i < segments.length; i++) if (segments[i].start < segments[i - 1].end - 1e-6) return false;
  return segments.length > 0;
}
