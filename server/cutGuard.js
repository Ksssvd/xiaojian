// cut_and_concat 的确定性保护（纯函数，可单测）：
// 1) 切点吸附：片段起止落在某个词内部时，移到该词较近的边界，避免切到半个字；
//    同时保证结果严格夹紧在 [0, duration] 内，且非重叠输入在吸附后不会产生重叠（避免同一个字重复念两遍）；
// 2) 统计实际删掉的文字，回给模型核对，防止误删正文。
import { joinTokens } from './subs.js';

const MIN_SEG = 0.15;
const EPS = 1e-6;
const round3 = (x) => Math.round(x * 1000) / 1000;

function wordAt(t, words) {
  return words.find((w) => t > w.s + EPS && t < w.e - EPS);
}

/** start/end 落在词内部时吸附到词边界（等距时保留这个词）；吸附后片段太短就改为向外吸附，并始终夹紧在 [0, duration] */
export function snapSegment(start, end, words, duration = Infinity) {
  const cap = Number.isFinite(duration) ? Math.max(0, duration) : Infinity;
  const clamp = (x) => Math.min(cap, Math.max(0, x));
  const rawS = clamp(start);
  const rawE = clamp(end);
  if (!words?.length || rawE <= rawS) return { start: round3(rawS), end: round3(rawE) };

  let s = rawS;
  let e = rawE;
  const ws = wordAt(s, words);
  if (ws) s = s - ws.s <= ws.e - s ? ws.s : ws.e;
  const we = wordAt(e, words);
  if (we) e = we.e - e <= e - we.s ? we.e : we.s;
  s = clamp(s);
  e = clamp(e);
  if (e - s < MIN_SEG) {
    // 向外吸附只会让片段变长，保证不变空
    s = clamp(ws ? ws.s : rawS);
    e = clamp(we ? we.e : rawE);
  }
  if (e < s) e = s;
  return { start: round3(s), end: round3(e) };
}

/**
 * 批量吸附多个片段：如果同素材相邻两个原始片段原本不重叠，
 * 吸附后若发生交叉（prev.end > cur.start），把当前片段起点推到前一段终点（或该词右边界）避免重复念字。
 */
export function snapSegments(rawSegs, getSource) {
  const out = [];
  for (let i = 0; i < rawSegs.length; i++) {
    const raw = rawSegs[i];
    const src = getSource(raw.source_id);
    const rawStart = Math.max(0, Number(raw.start));
    const rawEnd = Math.min(Number(raw.end), src.duration);
    let { start, end } = rawEnd > rawStart
      ? snapSegment(rawStart, rawEnd, src.words, src.duration)
      : { start: round3(rawStart), end: round3(rawEnd) };

    const prev = out[out.length - 1];
    const prevRaw = i > 0 ? rawSegs[i - 1] : null;
    if (prev && prevRaw && prev.source_id === raw.source_id && Number(prevRaw.end) <= Number(raw.start) + EPS && start < prev.end) {
      start = Math.min(end, prev.end);
      const ws = src.words?.length ? wordAt(start, src.words) : null;
      if (ws && ws.e <= end + EPS) start = round3(Math.min(end, ws.e));
    }
    out.push({ source_id: raw.source_id, start, end });
  }
  return out;
}

/**
 * 每个素材内，保留片段之外的词（按词中点判断）按连续区间分组。
 * segments: [{source_id,start,end}]；sources: { [id]: { words, duration } }
 * 返回 [{ source_id, start, end, text }]，只列有词的部分（纯停顿不列）
 */
export function removedWords(segments, sources) {
  const out = [];
  const ids = [...new Set(segments.map((s) => s.source_id))];
  for (const id of ids) {
    const words = sources[id]?.words;
    if (!words?.length) continue;
    const kept = segments.filter((s) => s.source_id === id);
    const inKept = (w) => {
      const mid = (w.s + w.e) / 2;
      return kept.some((k) => mid >= k.start && mid < k.end);
    };
    let run = [];
    const flush = () => {
      if (run.length) out.push({ source_id: id, start: run[0].s, end: run[run.length - 1].e, text: joinTokens(run.map((w) => w.w)) });
      run = [];
    };
    for (const w of words) {
      if (inKept(w)) flush();
      else run.push(w);
    }
    flush();
  }
  return out;
}
