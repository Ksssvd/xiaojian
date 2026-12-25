// 20 个动画镜头模板的画法。每个模板：mount(根节点, 参数, 上下文) 建好 DOM，
// 返回 update(镜头内时间 lt, 镜头时长 dur)，只根据时间设置样式（纯函数，可逐帧重复渲染）。
// 依次出场的时刻都从 cues.js 取，音效才能和动作对上。
import { clamp, easeOut, easeInOut, spring, h, place, rise, slide, pop, countUp } from './kit.js';
import { listTimes, questionHintAt, verdictAt, factAt } from './cues.js';

/** 内容整体缓慢推近，画面不会"死"住 */
function drift(root, lt, dur) {
  const s = 1 + 0.025 * easeInOut(lt / Math.max(dur, 0.1));
  root.style.transform = `scale(${s.toFixed(4)})`;
}

const R = {};

R.title = (root, p, ctx) => {
  root.classList.add('t-center');
  const tag = p.tag ? h('div', 'pill', p.tag, root) : null;
  const title = h('div', 'h-xl display balance', p.title, root);
  const bar = h('div', 'bar', null, root);
  const sub = p.subtitle ? h('div', 't-m sub balance', p.subtitle, root) : null;
  return (lt, dur) => {
    drift(root, lt, dur);
    if (tag) pop(tag, lt, 0.05);
    rise(title, lt, 0.12, ctx.u, 5);
    bar.style.width = `${(easeOut((lt - 0.4) / 0.6) * 22 * ctx.u).toFixed(1)}px`;
    if (sub) rise(sub, lt, 0.55, ctx.u, 3);
  };
};

R.question = (root, p, ctx) => {
  root.classList.add('t-center');
  const mark = h('div', 'qmark display', '?', root);
  const q = h('div', 'h-l display balance', p.question, root);
  const hint = p.hint ? h('div', 'pill ghost', p.hint, root) : null;
  return (lt, dur) => {
    drift(root, lt, dur);
    const s = spring(lt, 120, 14);
    mark.style.transform = `translate(-50%, -50%) scale(${(0.7 + 0.3 * s).toFixed(3)}) rotate(${(-8 + 8 * s + Math.sin(lt * 1.6) * 2).toFixed(2)}deg)`;
    mark.style.opacity = (0.16 * clamp(lt * 3)).toFixed(3);
    rise(q, lt, 0.15, ctx.u, 5);
    if (hint) pop(hint, lt, questionHintAt(dur));
  };
};

R.big_number = (root, p, ctx) => {
  root.classList.add('t-center');
  const num = h('div', 'num display accent', p.value, root);
  const bar = h('div', 'bar', null, root);
  const label = h('div', 'h-m balance', p.label, root);
  const note = p.note ? h('div', 't-s sub', p.note, root) : null;
  return (lt, dur) => {
    drift(root, lt, dur);
    num.textContent = countUp(p.value, lt / 1.1);
    pop(num, lt, 0);
    bar.style.width = `${(easeOut((lt - 0.5) / 0.6) * 14 * ctx.u).toFixed(1)}px`;
    rise(label, lt, 0.4, ctx.u, 4);
    if (note) rise(note, lt, 0.75, ctx.u, 3);
  };
};

R.bullets = (root, p, ctx) => {
  const head = h('div', 'h-l display', p.heading, root);
  const list = h('div', 'rows', null, root);
  const rows = p.points.map((t, i) => {
    const row = h('div', 'row', null, list);
    h('span', 'dot', null, row);
    h('span', 't-b', t, row);
    return row;
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    rise(head, lt, 0, ctx.u, 4);
    const { at } = listTimes('bullets', rows.length, dur);
    rows.forEach((row, i) => slide(row, lt, at[i], ctx.u));
  };
};

R.steps = (root, p, ctx) => {
  const head = h('div', 'h-l display', p.heading, root);
  const wrap = h('div', `steps ${ctx.portrait ? 'vertical' : 'horizontal'}`, null, root);
  const line = h('div', 'steps-line', null, wrap);
  const items = p.steps.map((t, i) => {
    const it = h('div', 'step', null, wrap);
    h('div', 'step-no', String(i + 1), it);
    h('div', 't-b', t, it);
    return it;
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    rise(head, lt, 0, ctx.u, 4);
    const { at, step: g } = listTimes('steps', items.length, dur);
    const prog = clamp((lt - 0.4) / (g * Math.max(1, items.length - 1) + 0.001));
    line.style.setProperty('--p', easeOut(prog).toFixed(3));
    items.forEach((it, i) => pop(it, lt, at[i]));
  };
};

R.compare = (root, p, ctx) => {
  const cols = h('div', 'compare', null, root);
  const mk = (title, points, cls) => {
    const card = h('div', `card ${cls}`, null, cols);
    h('div', 'h-m', title, card);
    const ul = h('div', 'rows tight', null, card);
    const rows = points.map((t) => {
      const row = h('div', 'row', null, ul);
      h('span', cls === 'win' ? 'tick' : 'cross', cls === 'win' ? '✓' : '✗', row);
      h('span', 't-b', t, row);
      return row;
    });
    return { card, rows };
  };
  const L = mk(p.left_title, p.left_points, 'lose');
  const vs = h('div', 'vs display', 'VS', cols);
  const Rt = mk(p.right_title, p.right_points, 'win');
  const verdict = p.verdict ? h('div', 'pill', p.verdict, root) : null;
  return (lt, dur) => {
    drift(root, lt, dur);
    slide(L.card, lt, 0, ctx.u, -10);
    const pr = spring(lt - 0.35, 200, 24);
    place(Rt.card, { x: (1 - pr) * 10 * ctx.u, o: clamp((lt - 0.35) * 4) });
    pop(vs, lt, 0.25);
    const rows = [...L.rows, ...Rt.rows];
    const { at } = listTimes('compare', rows.length, dur);
    rows.forEach((row, i) => rise(row, lt, at[i], ctx.u, 2));
    if (verdict) pop(verdict, lt, verdictAt(rows.length, dur));
  };
};

R.quote = (root, p, ctx) => {
  root.classList.add('t-center');
  const mark = h('div', 'quote-mark display accent', '“', root);
  const q = h('div', 'h-l display balance quote-text', '', root);
  const chars = [...p.quote];
  const spans = chars.map((c) => h('span', null, c, q));
  const src = p.source ? h('div', 't-s sub', `—— ${p.source}`, root) : null;
  return (lt, dur) => {
    drift(root, lt, dur);
    pop(mark, lt, 0);
    // 逐字浮现，整句在镜头前 55% 内出完
    const per = Math.min(0.06, (dur * 0.55 - 0.2) / chars.length);
    spans.forEach((s, i) => (s.style.opacity = clamp((lt - 0.2 - i * per) / 0.2).toFixed(3)));
    if (src) rise(src, lt, 0.2 + chars.length * per + 0.15, ctx.u, 2);
  };
};

R.keyword = (root, p, ctx) => {
  root.classList.add('t-center');
  const box = h('div', 'stamp', null, root);
  const word = h('div', 'word display', p.word, box);
  // 字越多字号越小，保证 6 个字也放得下
  const n = [...p.word].length;
  word.style.fontSize = `${Math.min(19, (ctx.portrait ? 70 : 110) / Math.max(n, 1))}rem`;
  const exp = h('div', 't-m balance', p.explain, root);
  return (lt, dur) => {
    drift(root, lt, dur);
    const s = spring(lt, 300, 20);
    place(box, { s: 1.5 - 0.5 * s, r: -4 + 1 * s, o: clamp(lt * 6) });
    rise(exp, lt, 0.5, ctx.u, 3);
  };
};

R.timeline = (root, p, ctx) => {
  const head = p.heading ? h('div', 'h-l display', p.heading, root) : null;
  const wrap = h('div', `timeline ${ctx.portrait ? 'vertical' : 'horizontal'}`, null, root);
  const line = h('div', 'tl-line', null, wrap);
  const nodes = p.events.map((e) => {
    const n = h('div', 'tl-node', null, wrap);
    h('div', 'tl-dot', null, n);
    h('div', 'tl-time accent', e.time, n);
    h('div', 't-b', e.text, n);
    return n;
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    if (head) rise(head, lt, 0, ctx.u, 4);
    const { at, step: g } = listTimes('timeline', nodes.length, dur);
    line.style.setProperty('--p', easeOut((lt - 0.3) / (g * nodes.length + 0.2)).toFixed(3));
    nodes.forEach((n, i) => rise(n, lt, at[i], ctx.u, 3));
  };
};

R.bar_chart = (root, p, ctx) => {
  const head = h('div', 'h-l display', p.heading, root);
  const chart = h('div', 'bars', null, root);
  const max = Math.max(...p.bars.map((b) => Number(b.value) || 0), 1);
  const rows = p.bars.map((b) => {
    const row = h('div', 'bar-row', null, chart);
    h('div', 'bar-label t-b', b.label, row);
    const track = h('div', 'bar-track', null, row);
    const fill = h('div', `bar-fill${Number(b.value) === max ? ' top' : ''}`, null, track);
    const val = h('div', 'bar-val t-b', '', row);
    return { fill, val, v: Number(b.value) || 0 };
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    rise(head, lt, 0, ctx.u, 4);
    const { at } = listTimes('bar_chart', rows.length, dur);
    rows.forEach((r, i) => {
      const pr = easeOut((lt - at[i]) / 0.9);
      r.fill.style.width = `${((r.v / max) * 100 * pr).toFixed(2)}%`;
      r.val.textContent = `${countUp(String(r.v), (lt - at[i]) / 0.9)}${p.unit || ''}`;
      r.val.style.opacity = clamp((lt - at[i]) * 3).toFixed(3);
    });
  };
};

R.ring = (root, p, ctx) => {
  root.classList.add('t-center');
  const size = 54 * ctx.u;
  const sw = 4.2 * ctx.u;
  const rad = (size - sw) / 2;
  const C = 2 * Math.PI * rad;
  const wrap = h('div', 'ring', null, root);
  wrap.style.width = wrap.style.height = `${size}px`;
  wrap.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <circle cx="${size / 2}" cy="${size / 2}" r="${rad}" fill="none" stroke="var(--line)" stroke-width="${sw}"/>
    <circle class="ring-fg" cx="${size / 2}" cy="${size / 2}" r="${rad}" fill="none" stroke="var(--accent)" stroke-width="${sw}"
      stroke-linecap="round" stroke-dasharray="${C}" stroke-dashoffset="${C}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg>`;
  const fg = wrap.querySelector('.ring-fg');
  const num = h('div', 'ring-num display', '0%', wrap);
  const label = h('div', 'h-m balance', p.label, root);
  const note = p.note ? h('div', 't-s sub', p.note, root) : null;
  const rawPct = clamp(Number(p.percent), 0, 100);
  const pct = rawPct / 100;
  const decimals = (String(p.percent).split('.')[1] || '').length;
  return (lt, dur) => {
    drift(root, lt, dur);
    const pr = easeOut((lt - 0.15) / 1.2);
    fg.setAttribute('stroke-dashoffset', String(C * (1 - pct * pr)));
    const shown = pr >= 0.999 ? rawPct : rawPct * pr;
    num.textContent = `${shown.toFixed(decimals)}%`;
    pop(wrap, lt, 0);
    rise(label, lt, 0.5, ctx.u, 3);
    if (note) rise(note, lt, 0.8, ctx.u, 2);
  };
};

R.checklist = (root, p, ctx) => {
  const head = h('div', 'h-l display', p.heading, root);
  const list = h('div', 'rows', null, root);
  const rows = p.items.map((t) => {
    const row = h('div', 'row check-row', null, list);
    const box = h('span', 'checkbox', null, row);
    const tick = h('span', 'check', '✓', box);
    h('span', 't-b', t, row);
    return { row, tick };
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    rise(head, lt, 0, ctx.u, 4);
    const { at } = listTimes('checklist', rows.length, dur);
    rows.forEach(({ row, tick }, i) => {
      slide(row, lt, at[i], ctx.u, 5);
      pop(tick, lt, at[i] + 0.25);
    });
  };
};

R.icon_grid = (root, p, ctx) => {
  const head = h('div', 'h-l display', p.heading, root);
  const cols = p.tiles.length <= 4 ? 2 : 3;
  const grid = h('div', 'grid', null, root);
  grid.style.gridTemplateColumns = `repeat(${ctx.portrait ? cols : Math.min(p.tiles.length, 6)}, 1fr)`;
  const tiles = p.tiles.map((t) => {
    const tile = h('div', 'tile', null, grid);
    h('div', 'tile-icon', t.icon, tile);
    h('div', 't-b', t.label, tile);
    return tile;
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    rise(head, lt, 0, ctx.u, 4);
    const { at } = listTimes('icon_grid', tiles.length, dur);
    tiles.forEach((t, i) => pop(t, lt, at[i]));
  };
};

const AI_NAME = /AI|ai|助手|机器人|小剪|GPT|模型|客服/;

R.chat = (root, p, ctx) => {
  const list = h('div', 'chat', null, root);
  const bubbles = p.messages.map((m) => {
    const side = AI_NAME.test(m.who) ? 'left' : 'right';
    const row = h('div', `chat-row ${side}`, null, list);
    h('div', 'chat-who', m.who, row);
    h('div', 'bubble t-b', m.text, row);
    return row;
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    const { at } = listTimes('chat', bubbles.length, dur);
    bubbles.forEach((b, i) => rise(b, lt, at[i], ctx.u, 3));
  };
};

R.myth_fact = (root, p, ctx) => {
  const myth = h('div', 'card mf myth', null, root);
  h('div', 'mf-tag', '误区', myth);
  const mt = h('div', 'h-m mf-text', p.myth, myth);
  const strike = h('div', 'strike', null, mt);
  const fact = h('div', 'card mf fact', null, root);
  h('div', 'mf-tag', '真相', fact);
  h('div', 'h-m', p.fact, fact);
  return (lt, dur) => {
    drift(root, lt, dur);
    rise(myth, lt, 0, ctx.u, 4);
    const t2 = factAt(dur);
    strike.style.width = `${(easeOut((lt - t2 + 0.5) / 0.4) * 100).toFixed(1)}%`;
    mt.style.opacity = (1 - 0.45 * clamp((lt - t2 + 0.3) / 0.3)).toFixed(3);
    rise(fact, lt, t2, ctx.u, 4);
  };
};

R.flow = (root, p, ctx) => {
  const head = p.heading ? h('div', 'h-l display', p.heading, root) : null;
  const wrap = h('div', `flow ${ctx.portrait ? 'vertical' : 'horizontal'}`, null, root);
  const parts = [];
  p.nodes.forEach((t, i) => {
    if (i > 0) parts.push({ el: h('div', 'arrow accent', ctx.portrait ? '↓' : '→', wrap), arrow: true });
    parts.push({ el: h('div', 'flow-node t-b', t, wrap), arrow: false });
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    if (head) rise(head, lt, 0, ctx.u, 4);
    const { at } = listTimes('flow', parts.length, dur);
    parts.forEach((x, i) => (x.arrow ? slide(x.el, lt, at[i], ctx.u, 3) : pop(x.el, lt, at[i])));
  };
};

R.ranking = (root, p, ctx) => {
  const head = h('div', 'h-l display', p.heading, root);
  const list = h('div', 'rows', null, root);
  const rows = p.items.map((t, i) => {
    const row = h('div', `row rank-row${i === 0 ? ' first' : ''}`, null, list);
    h('span', 'rank-no display', String(i + 1), row);
    h('span', 't-b', t, row);
    return row;
  });
  return (lt, dur) => {
    drift(root, lt, dur);
    rise(head, lt, 0, ctx.u, 4);
    // 从最后一名往上揭晓，第一名最后出现
    const { at } = listTimes('ranking', rows.length, dur);
    rows.forEach((row, i) => slide(row, lt, at[rows.length - 1 - i], ctx.u, 6));
  };
};

R.definition = (root, p, ctx) => {
  const term = h('div', 'term display accent', p.term, root);
  const card = h('div', 'card', null, root);
  h('div', 't-m', p.definition, card);
  const ex = p.example ? h('div', 't-s sub example', `例：${p.example}`, root) : null;
  return (lt, dur) => {
    drift(root, lt, dur);
    slide(term, lt, 0, ctx.u, 6);
    rise(card, lt, 0.35, ctx.u, 4);
    if (ex) rise(ex, lt, 0.75, ctx.u, 2);
  };
};

R.image_focus = (root, p, ctx) => {
  const frame = h('div', 'img-frame', null, root);
  const url = ctx.img(p.image);
  let img = null;
  if (url) {
    h('img', 'back', null, frame).src = url;
    img = h('img', null, null, frame);
    img.src = url;
  } else {
    h('div', 't-s sub', '（图片缺失）', frame);
  }
  const cap = h('div', 'h-m balance t-center-text', p.caption, root);
  return (lt, dur) => {
    pop(frame, lt, 0);
    if (img) img.style.transform = `scale(${(0.94 + 0.06 * easeInOut(lt / Math.max(dur, 0.1))).toFixed(4)})`;
    rise(cap, lt, 0.45, ctx.u, 3);
  };
};

R.ending = (root, p, ctx) => {
  root.classList.add('t-center');
  const ring1 = h('div', 'end-ring', null, root);
  const ring2 = h('div', 'end-ring two', null, root);
  const headline = h('div', 'h-xl display balance', p.headline, root);
  const cta = p.cta ? h('div', 'pill big', p.cta, root) : null;
  const handle = p.handle ? h('div', 't-m sub', p.handle, root) : null;
  return (lt, dur) => {
    [ring1, ring2].forEach((r, i) => {
      const k = easeOut((lt - i * 0.25) / 1.6);
      r.style.transform = `translate(-50%, -50%) scale(${(0.3 + 0.9 * k).toFixed(3)})`;
      r.style.opacity = (0.5 * (1 - k * 0.6) * clamp((lt - i * 0.25) * 4)).toFixed(3);
    });
    rise(headline, lt, 0.1, ctx.u, 5);
    if (cta) pop(cta, lt, 0.55);
    if (handle) rise(handle, lt, 0.8, ctx.u, 2);
  };
};

export const RENDERERS = R;
