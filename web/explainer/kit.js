// 动画公共函数：全部是"时间 → 状态"的纯函数，同一个时间点永远画出同一帧（渲染可重复）。

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const lerp = (a, b, t) => a + (b - a) * t;
export const easeOut = (t) => 1 - Math.pow(1 - clamp(t), 3);
export const easeInOut = (t) => {
  const x = clamp(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};

/** 闭式阻尼弹簧 0 → 1，会轻微过冲再停稳；纯函数，可以直接算任意时刻 */
export function spring(t, k = 180, d = 22) {
  if (t <= 0) return 0;
  const w0 = Math.sqrt(k);
  const z = d / (2 * w0);
  if (z < 1) {
    const wd = w0 * Math.sqrt(1 - z * z);
    return 1 - Math.exp(-z * w0 * t) * (Math.cos(wd * t) + ((z * w0) / wd) * Math.sin(wd * t));
  }
  return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
}

/** 可复现的伪随机（不能用 Math.random，否则两次渲染不一样） */
export function rng(seed) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function h(tag, cls, text, parent) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = text;
  if (parent) parent.appendChild(el);
  return el;
}

export function place(el, { x = 0, y = 0, s = 1, r = 0, o = 1 } = {}) {
  el.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scale(${s.toFixed(4)}) rotate(${r.toFixed(2)}deg)`;
  el.style.opacity = clamp(o).toFixed(3);
}

/** 从下方弹入 */
export function rise(el, lt, delay, u, dist = 6) {
  const p = spring(lt - delay);
  place(el, { y: (1 - p) * dist * u, o: clamp((lt - delay) * 4) });
}

/** 从左侧滑入 */
export function slide(el, lt, delay, u, dist = 8) {
  const p = spring(lt - delay, 200, 24);
  place(el, { x: (p - 1) * dist * u, o: clamp((lt - delay) * 4) });
}

/** 放大弹出 */
export function pop(el, lt, delay) {
  const p = spring(lt - delay, 260, 18);
  place(el, { s: 0.6 + 0.4 * p, o: clamp((lt - delay) * 5) });
}

/** "80%" "3.5倍" "10万+" → 数字从 0 涨到目标值；不是数字就原样显示 */
export function countUp(value, p) {
  const m = String(value).match(/^(\D*?)(\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|\d+(?:\.\d+)?)(.*)$/);
  if (!m) return String(value);
  const [, pre, num, post] = m;
  const decimals = (num.split('.')[1] || '').length;
  const cur = (Number(num.replace(/,/g, '')) * easeOut(p)).toFixed(decimals);
  return `${pre}${num.includes(',') ? cur.replace(/\B(?<!\.\d*)(?=(\d{3})+(?!\d))/g, ',') : cur}${post}`;
}

/** 动画字幕一条最多几个字（画面和导出的字幕文件共用） */
export const captionMax = (portrait) => (portrait ? 15 : 24);

/** 把一句口播按标点切成字幕小段（不拆开 3.5%、1,200、8:30 这类数字），每段时间按字数比例分配 */
export function captionChunks(text, maxLen) {
  const parts = String(text || '')
    .split(/(?<=[，。！？；：!?;、])|(?<=[.,:](?!\d))|(?<=(?<!\d)[,:])/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks = [];
  for (const part of parts) {
    let rest = part;
    while ([...rest].length > maxLen) {
      const chars = [...rest];
      let cutAt = maxLen;
      // 如果切点刚好落在数字/小数/百分号中间，往前退到数字开头（除非整个数字超过 maxLen）
      while (cutAt > 1 && /[\d.,:%]/.test(chars[cutAt]) && /[\d.,:%]/.test(chars[cutAt - 1])) cutAt--;
      if (cutAt <= 1) cutAt = maxLen;
      chunks.push(chars.slice(0, cutAt).join(''));
      rest = chars.slice(cutAt).join('');
    }
    if (rest) chunks.push(rest);
  }
  const total = chunks.reduce((n, c) => n + [...c].length, 0) || 1;
  let acc = 0;
  return chunks.map((c) => {
    const start = acc / total;
    acc += [...c].length;
    // 字幕不显示句末标点（保留数字末尾的 %）
    return { text: c.replace(/[，。；：,.;:、]$/, ''), start, end: acc / total };
  });
}
