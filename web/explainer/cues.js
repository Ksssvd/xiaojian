// 每个模板里"元素什么时候动"的时刻表。画面（templates.js）和音效（server/explainer/sfx.js）都从这里取，
// 保证声音和动作对得上。时间都是镜头内的秒数。

/** 依次出现的列表：[第一个元素的时刻, 理想间隔] */
const LIST = {
  bullets: [0.4, 0.45], steps: [0.4, 0.55], compare: [0.6, 0.25], timeline: [0.35, 0.5], bar_chart: [0.35, 0.22],
  checklist: [0.4, 0.45], icon_grid: [0.35, 0.18], chat: [0.2, 1.0], flow: [0.35, 0.22], ranking: [0.4, 0.4],
};

/** n 个元素各自的出场时刻；元素多、镜头短时自动压缩间隔，保证都在镜头前 60% 出完 */
export function listTimes(id, n, dur) {
  const [start, want] = LIST[id];
  const step = Math.min(want, Math.max(0.12, (dur * 0.6 - start) / Math.max(1, n)));
  return { step, at: Array.from({ length: n }, (_, i) => start + i * step) };
}
export const questionHintAt = (dur) => Math.min(0.9, dur * 0.45);
export const verdictAt = (n, dur) => Math.min(dur * 0.62, LIST.compare[0] + n * listTimes('compare', n, dur).step + 0.2);
export const factAt = (dur) => Math.min(dur * 0.45, 1.4);
export const COUNT_END = 1.0; // 大数字 / 圆环涨到目标值、看起来停住的时刻

const first = (a) => a[0];
const last = (a) => a[a.length - 1];
const list = (id, n, dur, s1, s2) => {
  const { at } = listTimes(id, n, dur);
  return [{ t: first(at), name: s1 }, ...(n > 1 ? [{ t: last(at), name: s2 }] : [])];
};

/** 一个镜头的候选音效（按重要程度排，排在前面的优先保留） */
const CUES = {
  title: () => [{ t: 0.12, name: 'whoosh_soft' }, { t: 0.55, name: 'glint' }],
  question: (p, dur) => [{ t: 0.1, name: 'pop' }, ...(p.hint ? [{ t: questionHintAt(dur), name: 'tick' }] : [])],
  big_number: () => [{ t: COUNT_END, name: 'hit' }, { t: 0.05, name: 'whoosh' }],
  bullets: (p, dur) => list('bullets', p.points.length, dur, 'slide', 'tick'),
  steps: (p, dur) => list('steps', p.steps.length, dur, 'pop', 'tick'),
  compare: (p, dur) => [
    { t: 0.25, name: 'whoosh' },
    ...(p.verdict ? [{ t: verdictAt(p.left_points.length + p.right_points.length, dur), name: 'success' }] : []),
  ],
  quote: () => [{ t: 0.05, name: 'whoosh_soft' }],
  keyword: () => [{ t: 0.1, name: 'impact' }],
  timeline: (p, dur) => list('timeline', p.events.length, dur, 'slide', 'pop'),
  bar_chart: (p, dur) => [{ t: last(listTimes('bar_chart', p.bars.length, dur).at) + 0.7, name: 'glint' }, { t: LIST.bar_chart[0], name: 'whoosh_soft' }],
  ring: () => [{ t: COUNT_END, name: 'glint' }, { t: 0.15, name: 'whoosh_soft' }],
  checklist: (p, dur) => list('checklist', p.items.length, dur, 'tick', 'success').map((c) => ({ ...c, t: c.t + 0.25 })),
  icon_grid: (p, dur) => list('icon_grid', p.tiles.length, dur, 'pop', 'tick'),
  chat: (p, dur) => listTimes('chat', p.messages.length, dur).at.map((t, i) => ({ t, name: i % 2 ? 'click' : 'pop' })),
  myth_fact: (p, dur) => [{ t: factAt(dur), name: 'hit' }, { t: 0.05, name: 'slide' }],
  flow: (p, dur) => list('flow', p.nodes.length * 2 - 1, dur, 'pop', 'tick'),
  ranking: (p, dur) => [{ t: last(listTimes('ranking', p.items.length, dur).at), name: 'success' }, { t: LIST.ranking[0], name: 'slide' }],
  definition: () => [{ t: 0.05, name: 'slide' }],
  image_focus: () => [{ t: 0.05, name: 'shutter' }],
  ending: (p) => [{ t: p.cta ? 0.55 : 0.1, name: 'logo' }],
};

export const MAX_PER_SHOT = 3;
export const MIN_GAP = 0.25;

export function shotCues(template, params, dur) {
  return (CUES[template]?.(params || {}, dur) || []).filter((c) => c.t >= 0 && c.t < dur - 0.1);
}

/**
 * 整条视频的音效表 [{ t, name }]（t 是动作发生的绝对时刻）。
 * 规则：每个镜头最多 3 个；任意两个至少隔 0.25 秒；同一种声音不连着响两次；收尾音只响一次。
 * subtle（轻一点）：每个镜头只留最重要的一个。
 */
export function planCues(shots, level = 'auto') {
  if (level === 'off') return [];
  const out = [];
  let logo = false;
  shots.forEach((s, i) => {
    const dur = s.end - s.start;
    const picked = shotCues(s.template, s.params, dur)
      .filter((c) => c.name !== 'logo' || (!logo && i === shots.length - 1))
      .slice(0, level === 'subtle' ? 1 : MAX_PER_SHOT)
      .sort((a, b) => a.t - b.t);
    for (const c of picked) {
      const t = s.start + c.t;
      const prev = out[out.length - 1];
      if (prev && (t - prev.t < MIN_GAP || prev.name === c.name)) continue;
      if (c.name === 'logo') logo = true;
      out.push({ t: Math.round(t * 1000) / 1000, name: c.name });
    }
  });
  return out;
}
