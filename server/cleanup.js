// 废话 / 重录识别（纯函数，不调模型）：给文字稿页标注"有把握"和"待你定"，也给 AI 当参考。
// 原则：拿不准的一律只标出来，不自动删。
import { cutSpans, gapRange, normalizeDoc, spansIn, withPace, DEFAULT_PACE, PACES } from '../web/edl.js';

const PUNCT = /[\s，。！？；：、,.!?;:…—~～"'“”‘’（）()]/g;
const SENT_END = /[。！？!?；;，,]$/;
export const core = (t) => String(t).replace(PUNCT, '').toLowerCase();
/** 核对原文用：同样不看标点和空格，但数字里的点和冒号要留着，3.5% 和 35% 不是一回事 */
const exact = (t) => core(String(t).replace(/\s/g, '').replace(/(?<=\d)[.:：](?=\d)/g, '·'));

const STRONG = /^[嗯呃额唔]+$/; // 几乎只会是语气词的字
const WEAK = new Set(['那个', '这个', '就是', '就是说', '然后', '然后呢', '反正', '的话', '怎么说呢', '对吧', '是吧', '啊', '哎', '诶', '呀', '哦', '那么']);
const CORRECTION = /不对|不是|重来|重新|说错|再来|口误|错了/;
const LONG_PAUSE = 0.7;

/** 按标点和停顿切成短句：[{ a, b, text }]（a..b 是词序号，含两端） */
export function splitClauses(words) {
  const out = [];
  let a = 0;
  for (let i = 0; i < words.length; i++) {
    const end = i === words.length - 1 || SENT_END.test(words[i].w) || words[i + 1].s - words[i].e > 0.5;
    if (!end) continue;
    const text = exact(words.slice(a, i + 1).map((w) => w.w).filter((t) => !STRONG.test(core(t))).join(''));
    out.push({ a, b: i, text });
    a = i + 1;
  }
  return out;
}

function bigrams(s) {
  const c = [...s];
  return c.slice(1).map((x, i) => c[i] + x);
}
/** 两句话字面相似度 0~1（相邻两字重合率） */
export function similarity(a, b) {
  const x = bigrams(a);
  const y = bigrams(b);
  if (!x.length || !y.length) return a === b ? 1 : 0;
  const pool = [...y];
  let hit = 0;
  for (const g of x) {
    const k = pool.indexOf(g);
    if (k >= 0) { hit++; pool.splice(k, 1); }
  }
  return (2 * hit) / (x.length + y.length);
}

const factsOf = (s) => (s.match(/\d+(?:[·.]\d+)*|[一二两三四五六七八九十][成倍]|[零一二两三四五六七八九十百千万亿]{2,}|不|没|无|非/g) || []).sort().join('|');

/** 疑似重录：前一句和后面 3 句内某句几乎一样，或只说了一半又从头说 */
export function findRetakes(words) {
  const cl = splitClauses(words);
  const out = [];
  for (let i = 0; i < cl.length; i++) {
    const p = cl[i];
    const len = [...p.text].length;
    if (len < 3) continue;
    for (let j = i + 1; j <= i + 3 && j < cl.length; j++) {
      const q = cl[j];
      if (words[q.a].s - words[p.b].e > 20) break;
      const prefix = [...q.text].length >= len && q.text.startsWith(p.text);
      const sim = similarity(p.text, q.text);
      if (!prefix && !(len >= 5 && sim >= 0.7)) continue;
      // 中间隔着的话如果是"不对，重来"这类改口，一起建议删；隔着正文就只删前一遍
      const between = cl.slice(i + 1, j);
      const allFix = between.every((c) => !c.text || CORRECTION.test(c.text));
      const b = allFix ? q.a - 1 : p.b;
      const differ = factsOf(p.text) !== factsOf(q.text);
      out.push({
        a: p.a, b, keep: [q.a, q.b], risky: differ || q.text === p.text, differ,
        reason: differ ? '和后面一句很像，但数字或"不/没"不一样，请听一下再决定'
          : q.text === p.text ? '和后面一句一模一样，可能是重说，也可能是故意强调'
            : prefix ? '话没说完又从头说了一遍，建议留后面那遍' : '和后面一句意思重复，像是重录，建议留后面那遍',
      });
      break;
    }
  }
  return out;
}

/** 紧挨着把同样的几个词说了两遍："AI 剪辑，AI 剪辑现在已经…"（只看两个字以上的） */
export function findRepeats(words) {
  const t = words.map((w) => exact(w.w));
  const out = [];
  for (let i = 0; i < t.length; i++) {
    for (let k = Math.min(8, Math.floor((t.length - i) / 2)); k >= 1; k--) {
      const text = t.slice(i, i + k).join('');
      if ([...text].length < 2 || STRONG.test(text) || !t.slice(i, i + k).every((x, j) => x && x === t[i + k + j])) continue;
      if (words[i + k].s - words[i + k - 1].e > 5) continue;
      out.push({ a: i, b: i + k - 1, keep: [i + k, i + 2 * k - 1], risky: false, reason: `「${text}」连着说了两遍，像是口吃或重说，也可能是强调` });
      i += k - 1;
      break;
    }
  }
  return out;
}

/** AI 删掉、但不属于语气词 / 口头禅 / 重录 / 重复的正文，需要用户核对。"重录"里数字或"不/没"和后一遍不同的，也要核对 */
export function contentCuts(words, cutWords, items) {
  const explained = new Set();
  for (const it of items) if (it.words && it.kind !== 'content' && !it.differ) for (let i = it.words[0]; i <= it.words[1]; i++) explained.add(i);
  const out = [];
  let run = null;
  for (const i of cutWords) {
    if (explained.has(i)) continue;
    if (run && i === run[1] + 1) run[1] = i;
    else out.push((run = [i, i]));
  }
  return out;
}

/**
 * 全部标注。loud = findLoudGaps 的结果（没量到音量时传 null，长停顿就只标待定）。
 * 返回 [{ id, kind, sure, words?: [a, b], gap?: i, keep?, reason }]
 */
export function analyze(words, duration, loud) {
  const out = [];
  const speech = new Set(loud?.speech || []);
  const blip = new Set(loud?.blip || []);
  words.forEach((w, i) => {
    const t = core(w.w);
    // "额"常是"销售额、金额"被拆开的半个词：和前后的字连着说就不算语气词
    const glued = /额|唔/.test(t) && ((i > 0 && w.s - words[i - 1].e < 0.12 && !SENT_END.test(words[i - 1].w)) || (i < words.length - 1 && words[i + 1].s - w.e < 0.12 && !SENT_END.test(w.w)));
    if (STRONG.test(t) && !glued) {
      // 前后都有明显停顿的单独一声"嗯"，可能是在回答，不能当废话
      const before = i === 0 ? 9 : w.s - words[i - 1].e;
      const after = i === words.length - 1 ? 9 : words[i + 1].s - w.e;
      const answer = (before > 0.6 && after > 0.6) || [...t].length > 1;
      out.push({ id: `w${i}`, kind: 'filler', sure: !answer, words: [i, i], reason: answer ? '单独一声，可能是回答，请确认' : '语气词' });
    } else if (WEAK.has(t)) {
      out.push({ id: `w${i}`, kind: 'weak', sure: false, words: [i, i], reason: '可能是口头禅，也可能有实际意思' });
    }
  });
  const taken = new Set();
  for (const r of [...findRetakes(words), ...findRepeats(words)]) {
    // 同一处只标一次
    if (taken.has(r.a) || taken.has(r.b)) continue;
    for (let i = r.a; i <= r.b; i++) taken.add(i);
    out.push({ id: `r${r.a}`, kind: 'retake', sure: false, words: [r.a, r.b], keep: r.keep, risky: r.risky, ...(r.differ ? { differ: true } : {}), reason: r.reason });
  }
  for (let i = -1; i < words.length; i++) {
    const g = gapRange(words, i, duration);
    const len = g.end - g.start;
    if (speech.has(i)) out.push({ id: `g${i}`, kind: 'loud', sure: false, gap: i, reason: '这里有声音但没听清是什么字，剪之前请听一下' });
    else if (blip.has(i)) out.push({ id: `g${i}`, kind: 'blip', sure: false, gap: i, reason: '停顿里有短促一声，多半是"嗯"或咳嗽' });
    else if (len > LONG_PAUSE) out.push({ id: `g${i}`, kind: 'pause', sure: !!loud, gap: i, reason: `停顿 ${len.toFixed(1)} 秒` });
  }
  return out;
}

/** 在 at 秒附近（前后 15 秒内）找一串连续的词，拼起来正好是 want；有多处时取最近的 */
function locate(words, texts, want, at) {
  let best = null;
  for (let i = 0; i < words.length; i++) {
    if (Math.abs(words[i].s - at) > 15) continue;
    let text = '';
    for (let k = i; k < words.length && exact(text).length < want.length; k++) {
      text += texts[k];
      if (exact(text) === want && core(texts[i]) && (!best || Math.abs(words[i].s - at) < best.d)) best = { d: Math.abs(words[i].s - at), a: i, b: k };
    }
  }
  return best && Array.from({ length: best.b - best.a + 1 }, (_, k) => best.a + k);
}

const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);
/** 第 i 处停顿两侧的词删了几边：0 都在 / 1 只删一边 / 2 都删了。片头片尾只有一侧有词，删了算 1 */
export function cutSides(cut, i, n) {
  return (i >= 0 && cut.has(i) ? 1 : 0) + (i + 1 < n && cut.has(i + 1) ? 1 : 0);
}

/**
 * 按要求修改剪辑稿（AI 的"剪口播"工具用），返回 { doc, warnings }。只改点名的部分，其余照旧。
 * clean：删有把握的语气词；maxPause：超过这么长的停顿压成短气口（有声音没识别出字的除外）；
 * cut / restore：[{ start, end, text }] 原始时间轴，按词的中点归属，时间偏一点也不会切到半个字；
 * 给了 text（要删的原文）就核对：时间和文字对不上时以文字为准，在附近找到那几个词；找不到就报错，不猜。
 * 用户改过错字的地方，按改后的字或原来识别的字写都算对。
 * autoGaps：以前由 maxPause 压掉的停顿（不是用户点的），放宽 maxPause 时这些可以放回来；返回里带上新的一份。
 */
export function editDoc(doc, words, duration, loud, { clean = false, maxPause, pace, cut, restore, autoGaps = [] } = {}) {
  const cutWords = new Set(doc.cutWords);
  const cutGaps = new Set(doc.cutGaps);
  let pads = doc.pads || [];
  // 点名留过画面、定过边界的停顿不算自动压的（旧成片的记录里可能混着）
  const auto = new Set(autoGaps.filter((i) => cutGaps.has(i) && !pads.some((p) => p.i === i) && !spansIn(doc, gapRange(words, i, duration)).length));
  const speech = new Set(loud?.speech || []);
  const warnings = [];
  let keepSpans = doc.keepSpans || [];
  const heard = words.map((w) => w.w);
  const shown = heard.map((t, i) => doc.fixes?.[i] ?? t);
  /** drop：这些范围是要删的，里面点名留过的画面也一起删 */
  const hits = (list, drop) => {
    const out = [];
    for (const r of Array.isArray(list) ? list : []) {
      const a = Number(r?.start);
      const b = Number(r?.end);
      if (!(b > a)) throw new Error(`时间范围不对：[${r?.start}, ${r?.end}]`);
      let found = words.flatMap((w, i) => ((w.s + w.e) / 2 >= a && (w.s + w.e) / 2 < b ? [i] : []));
      const want = exact(r.text ?? '');
      if (r.text !== undefined && !want) throw new Error(`${a}–${b} 的 text 是空的：照抄这段的原文再调用`);
      const matches = (texts) => exact(found.map((i) => texts[i]).join('')) === want;
      if (want && !matches(shown) && !matches(heard)) {
        const near = locate(words, shown, want, a) || locate(words, heard, want, a);
        if (!near) throw new Error(`${a}–${b} 的原文是「${found.map((i) => shown[i]).join('')}」，和你写的「${r.text}」对不上；请对照文字稿改好时间和文字再调用`);
        found = near;
      }
      const before = keepSpans;
      if (drop) keepSpans = found.length ? cutSpans(keepSpans, words[found[0]].s, words[found.at(-1)].e) : cutSpans(keepSpans, a, b);
      if (!found.length && JSON.stringify(before) === JSON.stringify(keepSpans)) warnings.push(`${a}–${b} 里没有文字，没有删到内容`);
      out.push(...found);
    }
    return out;
  };
  if (clean) for (const it of analyze(words, duration, loud)) if (it.kind === 'filler' && it.sure) cutWords.add(it.words[0]);
  for (const i of hits(cut, true)) cutWords.add(i);
  const back = new Set(hits(restore));
  for (const i of back) {
    cutWords.delete(i);
    // 加回来的是连着的一段话：中间的停顿也照原样回来，按秒数自动压掉的除外
    if (back.has(i + 1) && !auto.has(i) && (doc.cutWords.includes(i) || doc.cutWords.includes(i + 1))) cutGaps.delete(i);
  }
  if (maxPause !== undefined) {
    if (!(Number(maxPause) >= 0.2)) throw new Error('max_pause 至少 0.2 秒');
    for (let i = -1; i < words.length; i++) {
      const g = gapRange(words, i, duration);
      const long = g.end - g.start > Number(maxPause);
      if (long && !speech.has(i) && !cutGaps.has(i)) { cutGaps.add(i); auto.add(i); }
      if (!long && auto.has(i)) { cutGaps.delete(i); auto.delete(i); }
      // 早就压过、但气口单独留得比这次要求还长的：回到平常的气口。点名留的画面不动
      const own = long && cutGaps.has(i) && !speech.has(i) && !spansIn({ keepSpans }, g).length && pads.find((p) => p.i === i);
      const usual = PACES[pace || doc.pace] || PACES[DEFAULT_PACE];
      if (own && (own.after ?? usual.after) + (own.before ?? usual.before) > Number(maxPause)) pads = pads.filter((p) => p !== own);
    }
    const blips = (loud?.blip || []).filter((i) => cutGaps.has(i) && !doc.cutGaps.includes(i)).length;
    const shown = range(-1, words.length).filter((i) => cutGaps.has(i) && spansIn({ keepSpans }, gapRange(words, i, duration)).reduce((n, s) => n + s.end - s.start, 0) > Number(maxPause)).length;
    if (shown) warnings.push(`有 ${shown} 处停顿里是之前点名要留的画面，没有压缩；用户不要了再用 cut_and_concat 重新指定要留的时间`);
    if (blips) warnings.push(`压掉的停顿里有 ${blips} 处带短促一声（多半是"嗯"或咳嗽），已标在「文字稿」页，请用户听一下有没有误删`);
    if (!loud) warnings.push('这条素材没能量出音量，分不清停顿里有没有说话声，请用户试看时留意');
  }
  // 有说话声的停顿：只删了它一侧的字时，停顿本身也完整留下，不能跟着那个字一起没了
  const keepGaps = new Set(doc.keepGaps || []);
  let saved = 0;
  for (const i of speech) {
    const now = cutSides(cutWords, i, words.length);
    const was = cutSides(new Set(doc.cutWords), i, words.length);
    const g = gapRange(words, i, duration);
    if (cutGaps.has(i)) continue; // 用户自己决定压掉的
    if (now === 1 && was !== 1) keepGaps.add(i);
    if (now === 2 && was !== 2) keepGaps.delete(i); // 两边的话都删了，中间不能孤零零剩一段含糊声
    if (keepGaps.has(i) || (maxPause !== undefined && now === 0 && g.end - g.start > Number(maxPause))) saved++;
  }
  if (saved) warnings.push(`有 ${saved} 处停顿里有声音但没识别出字，为防误删已保留，用户可以在「文字稿」页自己决定`);
  // 点名留的画面整段不要了：为它定的边界也跟着作废，不然两边的话会硬接在一起
  const still = (list, i) => spansIn({ keepSpans: list }, gapRange(words, i, duration)).length;
  pads = pads.filter((p) => !still(doc.keepSpans, p.i) || still(keepSpans, p.i));
  const next = { ...doc, pads, cutWords: [...cutWords], cutGaps: [...cutGaps], keepGaps: [...keepGaps], keepSpans };
  return { doc: normalizeDoc(pace ? withPace(next, words, duration, pace) : next, words.length), warnings, autoGaps: [...auto] };
}
