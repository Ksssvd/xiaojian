// 剪完通读一遍：把留下的话按顺序连起来，让模型专找读不通的地方，给出"这几句应该读成什么"。
// 不靠句式：模型只写结果，删哪些、加回哪些由这里和原文对齐算出来；写的不是原话就作废，不猜。
import crypto from 'node:crypto';
import { normalizeDoc } from '../web/edl.js';
import { CORRECTION, core, exact, userForbids } from './cleanup.js';

const SYSTEM = `你是口播剪辑的审稿人。给你一条口播的逐句原话（按说的顺序编号），〔〕里的已经剪掉了，"停N秒"是说话中间的空白。
把没剪掉的从头到尾连起来读，像观众一样听，找出读不通的地方，写出这几句应该读成什么。

要改的只有这几种：
1. 说话人说错了又改口或重录，错的那一遍还留着。判断方法：后面有没有一句话是在说"前面那句不算"（说法千变万化，可能只是一声叹气、解释为什么看错、查了一下、跟旁边的人说话），然后把同一件事又说了一遍。有的话，错的内容和中间那些话都不要，只留最后说对的。中间那句已经剪掉了、错的内容却还在，最容易漏：看见〔〕就往前看它否定的是什么。
2. 说给自己或工作人员听的话（喊停、找稿子、嗓子不行、再来一条）还留着。
3. 话说到一半断了，后面又从头说。
4. 只剪了半句，剩下的接不上；或者把说对的那遍、主语、前提剪掉了：把该有的加回来。

这些是正常内容，不要动：两件事的对比和并列（两个人、两种情况、左和右、周六和周日），哪怕句子很像；问句和回答；故意重复、强调、歌词；转述别人说的话、讲以前做错的事；"不是A，是B"这种说明；开场的招呼和过渡、故事、闲话、玩笑。
语气词、口头禅、用户点名要删的内容由别人处理，不归你管。
分不清前后两个说法哪个对，就不改，写进 unsure。

用户的要求优先：用户说不要删、不要动的绝不能删；用户只要求做某一样，和它无关的就不改。

只输出 JSON：{"fixes":[{"why":"哪句话否定了哪句话，或哪里读不通","from":起始句号,"to":结束句号,"head":"第 from 句里，说错之前就说好了、后面没有重说的开头，没有就写空字符串","text":"这几句改好以后剩下的原话，从 head 开始写"}],"unsure":["第几句和第几句说法不一样：…"]}
- text 只能由这几句的原话按原来的顺序删减而成，一个字都不能改、不能加；全删就写空字符串。
- text 要把第 from 句到第 to 句完整写出来：除了该删的，这几句里其余的话一个都不能少，尤其是说错之前的开头。
  例：〖3. 我们店从早到晚都有人，店里一共有八张桌子，哦搬走了两张，六张桌子，周末要排队。〗→ {"from":3,"to":3,"head":"我们店从早到晚都有人，店里一共有","text":"我们店从早到晚都有人，店里一共有六张桌子，周末要排队。"}
  例：〖3. 先放盐再放糖。4. 〔哎呀顺序乱了，〕先放糖再放盐，然后关火。〗→ {"from":3,"to":4,"head":"","text":"先放糖再放盐，然后关火。"}
- 停顿标记和〔〕不要写进 text。不用改的句子不要写进 fixes。
- 没有要改的就输出 {"fixes":[],"unsure":[]}。大多数口播只有零到三处，宁可少改，不要润色。`;

const CHECK = `下面每条是口播里说错又改口的一处：原话、为什么改，和剪完剩下的话。逐条把"剩下的话"读一遍，只查两件事：
1. 少了：说错之前就说好的开头（主语、动词、"一共有""每天大概"这类），后面没有重说，却被一起删了，剩下的句子没头没尾。要补回来，除了说错的，原话里其余的都不能丢。
2. 多了：说错的内容、道歉、解释为什么看错、"应该是"这类过渡的话、录制时跟别人说的话还留着。要去掉。
只输出 JSON：{"fixes":[{"n":序号,"少了":"被一起删掉、要补回来的原话，没有就写空字符串","多了":"还要去掉的，没有就写空字符串","text":"改好的整段"}]}，只写需要改的条，都没问题就输出 {"fixes":[]}。text 只能由那条原话按原来的顺序删减而成，不能改字、加字。`;


const LINES_MAX = 4000; // 一次给模型看这么多字，更长的分段同时看
const OVERLAP = 6;

const SENTENCE_MAX = 80; // 有的转写没有句号：太长就在停顿或逗号处断开
/** 按句末标点切成整句：[{ a, b }]（词序号，含两端） */
export function splitSentences(words) {
  const out = [];
  let a = 0;
  let size = 0;
  words.forEach((w, i) => {
    size += core(w.w).length;
    const rest = i + 1 < words.length ? words[i + 1].s - w.e : 9;
    if (i < words.length - 1 && !/[。！？!?；;]$/.test(w.w) && !(size > SENTENCE_MAX && (rest > 0.4 || /[，,]$/.test(w.w)))) return;
    out.push({ a, b: i });
    a = i + 1;
    size = 0;
  });
  return out;
}

/** 逐句原话，剪掉的词放进〔〕 */
export function scriptLines(words, sentences, cut) {
  return sentences.map(({ a, b }, n) => {
    let line = '';
    let off = false;
    for (let i = a; i <= b; i++) {
      if (cut.has(i) !== off) { off = !off; line += off ? '〔' : '〕'; }
      line += (/[a-z0-9]$/i.test(line) && /^[a-z0-9]/i.test(words[i].w) ? ' ' : '') + words[i].w;
      const pause = i + 1 < words.length ? words[i + 1].s - words[i].e : 0;
      if (pause >= 0.4) line += `（停${pause.toFixed(1)}秒）`;
    }
    return `${n + 1}. ${line}${off ? '〕' : ''}`;
  });
}

/**
 * text 是第 a..b 个词删减后剩下的话：算出留哪些词。断开的地方越少越好，一样少时留后面的（改口是后面的对）。
 * 拼不出来、或者只留了半个词，返回 null
 */
export function alignKept(words, [a, b], text) {
  const want = [...core(text)];
  if (!want.length) return [];
  const toks = [];
  for (let i = a; i <= b; i++) toks.push([...core(words[i].w)]);
  const n = toks.length;
  // best[i][k]：从第 i 个词起，还要拼 want[k..]，前一个词留着(0)或没留(1)时，最少分成几截
  const memo = new Map();
  const solve = (i, k, off) => {
    if (k === want.length) return { cost: 0 };
    if (i === n) return null;
    const key = (i * (want.length + 1) + k) * 2 + off;
    if (memo.has(key)) return memo.get(key);
    const t = toks[i];
    const skip = solve(i + 1, k, 1);
    let best = skip && { cost: skip.cost, take: false };
    if (t.every((c, j) => want[k + j] === c)) {
      const next = solve(i + 1, k + t.length, 0);
      if (next && (!best || next.cost + off < best.cost)) best = { cost: next.cost + off, take: true };
    }
    memo.set(key, best);
    return best;
  };
  if (!solve(0, 0, 1)) return null;
  const kept = [];
  for (let i = 0, k = 0, off = 1; i < n && k < want.length; i++) {
    if (solve(i, k, off).take) { kept.push(a + i); k += toks[i].length; off = 0; } else off = 1;
  }
  return kept;
}

const span = ({ a, b }) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
const readJson = (reply) => JSON.parse(/\{[\s\S]*\}/.exec(reply)?.[0]);

/**
 * 模型的回复 → { fixes: [{ a, b, keep: [词…], why }], unsure, dropped: [没法用的，说给 AI 听] }。
 * 只认第 from..to-1 句（从 0 数）：分段看长稿时，改到自己没看到的句子一定是编号写错了
 */
export function parseReview(reply, words, sentences, from = 0, to = sentences.length) {
  const data = readJson(reply);
  // 句号只有模型看得到，说给用户听要换成第几秒
  const timed = (t) => String(t ?? '').replace(/第?(\d+)(?:\s*[-–~到至、]\s*\d+)*\s*句/g, (m, n) => (sentences[n - 1] ? `${words[sentences[n - 1].a].s.toFixed(1)} 秒处` : m));
  const fixes = [];
  const dropped = [];
  for (const f of Array.isArray(data.fixes) ? data.fixes : []) {
    const [p, q] = [Number(f?.from) - 1, Number(f?.to) - 1];
    const seen = (n) => (n >= from && n < to ? sentences[n] : undefined);
    const [head, text] = [f?.head, f?.text].map((t) => String(t ?? '').replace(/（停[\d.]+秒）|[〔〕]/g, ''));
    const whole = core(text).startsWith(core(head)) ? text : head + text; // 说好了的开头又漏写了
    const blank = typeof f?.text !== 'string' || (f.text !== '' && !core(text)); // 整句不要是明写空字符串；空格、光有标点是没答好
    const fit = (m, n) => (seen(m) && seen(n) && m <= n ? alignKept(words, [seen(m).a, seen(n).b], whole) : null);
    let [m, n, keep] = [p, q, blank ? null : fit(p, q)];
    // 改好的话写对了、句号却少写一句：那一句整句都写在里面，才把它补进范围
    if (!keep && !blank && seen(p) && seen(q) && p <= q) {
      for (const [c, d, extra] of [[p, q + 1, q + 1], [p - 1, q, p - 1]]) {
        const got = new Set(fit(c, d));
        if (keep || !got.size || !span(seen(extra)).every((i) => got.has(i))) continue;
        [m, n, keep] = [c, d, [...got]];
      }
    }
    if (!keep) { dropped.push(`${seen(p) ? `${words[seen(p).a].s.toFixed(1)} 秒处：` : ''}${timed(f?.why) || '没说原因'}`); continue; }
    fixes.push({ a: seen(m).a, b: seen(n).b, keep, why: timed(f.why), ...(Number(f.kind) ? { kind: Number(f.kind) } : {}) });
  }
  return { fixes, unsure: (Array.isArray(data.unsure) ? data.unsure : []).map(timed), dropped };
}

const LEFTOVER = `这条已经按用户要的时长删掉了一些内容（〔〕里的），那些不要加回来。这次只检查剩下的话连起来读：删剩的半句、接不上的残句、开头是"所以、还、它、这个"却没了前提的句子，整句删掉。`;

/** 用户只要求去掉一部分时：说清只找哪种，并让它标上是哪种，标错、没标的一律不动 */
const SCOPES = {
  crew: { note: '这次用户只要求去掉工作人员说的话、跟工作人员说的话和录制时的闲话（上面第 2 种）。说错又改口的内容、改口时的解释、重复、残句都不要动，也不要加回什么。必须一听就是录制现场的话才算：喊停、找稿子、调设备、让人帮忙、交代哪段掐掉。讲给观众的话、故事里人物说的话、没头没尾的半句都是正文，不算；拿不准就不改，写进 unsure。没有这种话就输出空的 fixes，很常见。', ok: (kind) => kind === 2 },
  nocrew: { note: '用户说了工作人员的话、录制时的闲话（上面第 2 种）要留着，不要动。', ok: (kind) => [1, 3, 4].includes(kind) },
};

/** 通读的说明改了，以前存下的结果就不能再用 */
export const READ_VERSION = crypto.createHash('sha1').update(SYSTEM + CHECK + SCOPES.crew.note + SCOPES.nocrew.note).digest('hex').slice(0, 8);

/** 通读。ask(system, user) 返回模型的回复；cut 是已经剪掉的词；leftover：压过时长，只找删剩的残句；scope：只找哪些（见 SCOPES） */
export async function readThrough(words, cut, request, ask, { leftover = false, scope = 'all' } = {}) {
  const part = leftover ? null : SCOPES[scope];
  const sentences = splitSentences(words);
  const lines = scriptLines(words, sentences, cut);
  const pages = [];
  for (let i = 0; i < lines.length;) {
    let j = i;
    for (let size = 0; j < lines.length && (j === i || size + lines[j].length <= LINES_MAX); j++) size += lines[j].length;
    pages.push([i, j]);
    if (j >= lines.length) break;
    i = Math.max(i + 1, j - OVERLAP);
  }
  const all = await Promise.all(pages.map(([i, j]) => ask(SYSTEM, `用户的要求：${request || '把口播剪干净'}\n${leftover ? `${LEFTOVER}\n` : ''}${part ? `${part.note}每条 fixes 里加上 "kind"：属于上面第几种，只写数字。\n` : ''}\n逐句原话：\n${lines.slice(i, j).join('\n')}`)));
  const out = { fixes: [], unsure: [], dropped: [] };
  for (const [n, reply] of all.entries()) {
    const r = parseReview(reply, words, sentences, ...pages[n]);
    // 重叠的几句两段都看过：说法一样就算一处，不一样的都不算，不能两边各删一半把整句删没了
    for (const f of r.fixes) {
      if (part && !part.ok(f.kind)) { if (!f.kind) out.dropped.push(`${words[f.a].s.toFixed(1)} 秒处：${f.why || '没说原因'}`); continue; }
      const cuts = (x, [a, b]) => span({ a, b }).filter((i) => !x.keep.includes(i)).join();
      const met = out.fixes.filter((g) => g.page < n && g.a <= f.b && f.a <= g.b);
      const clash = met.filter((g) => { const both = [Math.max(f.a, g.a), Math.min(f.b, g.b)]; return cuts(f, both) !== cuts(g, both); });
      if (clash.length) {
        out.fixes = out.fixes.filter((g) => !clash.includes(g));
        out.dropped.push(...[...clash, f].map((g) => `${words[g.a].s.toFixed(1)} 秒处：${g.why || '没说原因'}`));
      } else if (!met.some((g) => g.a <= f.a && g.b >= f.b)) out.fixes.push({ ...f, page: n });
    }
    out.unsure.push(...r.unsure);
    out.dropped.push(...r.dropped);
  }
  // 改了的地方再单独读一遍：最常见的毛病是把没说错的开头一起删了，或者留了半句解释
  // 要告诉它为什么改：不知道哪句是错的，会把第一遍删对了的错话又加回来
  const mixed = out.fixes.filter((f) => f.keep.length); // 整段删掉的没有"剩下的话"可读
  if (mixed.length && !leftover) {
    const plain = (list) => list.map((i) => words[i].w).join('');
    const reply = await ask(CHECK, mixed.map((f, n) => `${n + 1}. 原话：${plain(span(f))}\n   为什么改：${f.why}\n   剩下的话：${plain(f.keep)}`).join('\n')).catch((err) => { if (err.fatal) throw err; return ''; }); // 没答上来就用第一遍的结果；欠费、记不了账、点了停止要停下
    let better = [];
    try { better = readJson(reply).fixes; } catch { /* 答得不成样子，和没答上来一样 */ }
    for (const x of Array.isArray(better) ? better : []) {
      const f = mixed[Number(x?.n) - 1];
      const keep = f && typeof x.text === 'string' && core(x.text) ? alignKept(words, [f.a, f.b], x.text) : null;
      // 加回来的话要和它自己写的"少了"对得上；说没少、整段里却多出话来，是把删对了的又抄了回来
      const lack = core(x?.['少了'] ?? '');
      if (keep?.every((i) => f.keep.includes(i) || lack.includes(core(words[i].w)))) f.keep = keep;
    }
  }
  return out;
}

const DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
/** 数字写法统一："八点半""8点半"都是 8点半，"十五"是 15 */
const plain = (t) => exact(t)
  .replace(/([一二两三四五六七八九])?十([一二三四五六七八九])?(?![百千万亿])/g, (_, a, b) => `${a ? DIGITS[a] : 1}${b ? DIGITS[b] : 0}`)
  .replace(/[零一二两三四五六七八九](?!十)/g, (c) => DIGITS[c]);
/** 一句里的数字、星期、时段：[[哪一类, 是多少]…]。同一类、不是同一个，就是两种说法 */
function factsIn(text) {
  const all = plain(text);
  const clock = /(\d+)点(半|\d+(?:分(?!钟))?)?/g; // 几点几分当一个时刻看
  const t = all.replace(clock, '，');
  return [
    ...[...all.matchAll(clock)].map((m) => ['时刻', `${m[1]}点${(m[2] || '').replace('分', '')}`]),
    ...[...t.matchAll(/(?:周|星期|礼拜)([\d日天末])/g)].map((m) => ['星期', m[1]]),
    ...[...t.matchAll(/(早上|早晨|上午|中午|下午|傍晚|晚上|凌晨)/g)].map((m) => ['时段', m[1]]),
    ...[...t.replace(/(?:周|星期|礼拜)\d/g, '').matchAll(/(\d+(?:·\d+)*[十百千万亿]*)([^\d百千万亿]?)(半?)/g)]
      .filter((m) => !(m[1] === '1' && /[下起直样定些边般旦共切]/.test(m[2]))).map((m) => [`数字${m[2]}`, m[1] + m[3]]),
  ];
}
/** 两小句是不是同一句话的两种说法：大半的字相同；很短的看是不是"东门 / 西门"这样只换了前面的字 */
function sameLine(x, y) {
  const [a, b] = [[...x], [...y]];
  if (b.length < 4 && a.length >= b.length) {
    const tail = a.slice(-b.length);
    return b.length > 1 && !/[的了吗呢啊吧呀]$/.test(y) && tail.at(-1) === b.at(-1) && b.filter((c, i) => c === tail[i]).length * 2 >= b.length;
  }
  const pool = [...a];
  const hit = b.filter((c) => { const k = pool.indexOf(c); if (k >= 0) pool.splice(k, 1); return k >= 0; }).length;
  return (2 * hit) / (a.length + b.length) >= 0.6;
}
/** 用户自己说了留前面那个，或后面那个不要 */
function userPicks(request, early, late) {
  const mentions = (p, text) => { const t = plain(text); return factsIn(text).some(([k, v]) => /\d/.test(v) && p.includes(k.startsWith('数字') ? v.replace('半', '') + k.slice(2) : v)) || Array.from({ length: Math.max(0, t.length - 2) }, (_, i) => t.slice(i, i + 3)).some((x) => p.includes(x)); };
  return String(request).split(/[，。；！？\n,;!?]+/).map(plain).some((p) => {
    const keep = /留|用|为准|(?<!不)对的|正确/.test(p) && !/不要留|不留|不用/.test(p);
    const drop = /删|不要|去掉|剪掉|错/.test(p) && !/不要删|别删/.test(p);
    const nth = (w) => new RegExp(`(?:${w})(?:面|边)?(?:说)?的?[那这1]*[遍个次句种版]`).test(p);
    return (keep && (nth('前|第1|头1') || mentions(p, early))) || (drop && !keep && (nth('后|第2|最后') || (mentions(p, late) && !mentions(p, early))));
  });
}
const NEARBY = 3; // 往前、往后各看几句
/**
 * 保险：改口总是后说的算。要删的第 a..b 个词里，有没有和前面留着的话说法不一样、后面又没有再说一遍的；
 * 有就返回 { early: [a, b], late: [a, b] }，两处都该留着。gone(i)：第 i 个词最后会不会被删。
 * 只是没说完的半句、或和前面一字不差的，删了不丢东西，不算。
 */
export function losesLater(words, [a, b], gone, request = '') {
  const sentences = splitSentences(words);
  const at = (i) => sentences.findIndex((s) => i >= s.a && i <= s.b);
  // 按标点断成小句，删掉的词不算
  const lines = (from, to, use) => {
    const out = [];
    let cur = null;
    for (let i = from; i <= to; i++) {
      if (use(i)) { if (cur) { cur.b = i; cur.text += words[i].w; } else out.push((cur = { a: i, b: i, text: words[i].w })); }
      if (!use(i) || /[，。！？、,.!?；;]$/.test(words[i].w)) cur = null;
    }
    return out.map((x) => ({ ...x, said: plain(x.text) })).filter((x) => x.said);
  };
  const stay = (i) => !gone(i);
  const early = lines(sentences[Math.max(0, at(a) - NEARBY + 1)].a, a - 1, stay);
  const after = lines(b + 1, sentences[Math.min(sentences.length - 1, at(b) + Math.max(NEARBY, at(b) - at(a) + 1))].b, stay);
  const before = early.map((x) => x.said).join('');
  /** 前面原样说过：半句残片、重复。接在"不"或数字后面的不算，"不去"和"去"是两回事 */
  const saidBefore = (t) => { for (let k = before.indexOf(t); k >= 0; k = before.indexOf(t, k + 1)) if (!/[不没别未\d]/.test(before[k - 1] || '')) return true; return false; };
  for (const x of lines(a, b, () => true)) {
    if (saidBefore(x.said)) continue;
    const facts = factsIn(x.text);
    // "每户领三包，哎是按斤发的，三斤"：单位也换了，但都是接着同一句说的数
    const swap = /\d[^\d]{0,2}$/.test(early.at(-1)?.said || '') && /^是?\d/.test(x.said) && !after.some((y) => y.a === b + 1 && /^是?\d/.test(y.said));
    for (const p of early.toReversed()) {
      const known = factsIn(p.text);
      const clash = facts.filter(([k, v]) => known.some(([q, w]) => q === k && w !== v) && !known.some(([q, w]) => q === k && w === v));
      const again = swap && p === early.at(-1) ? false : clash.length ? clash.every(([k]) => after.some((y) => factsIn(y.text).some(([q]) => q === k))) : after.some((y) => sameLine(y.said, x.said) || sameLine(x.said, y.said));
      if ((clash.length || (swap && p === early.at(-1)) || (!CORRECTION.test(x.said) && sameLine(p.said, x.said))) && !again && !userPicks(request, p.text, x.text)) return { early: [p.a, p.b], late: [x.a, x.b] };
    }
  }
  return null;
}
/** 把 [a, b] 里留错删对的地方从 cut 里拿回来：只拿到冲突的那一小句为止，后面该删的照删。返回拿回来的各处 */
export function restoreLater(words, [a, b], cut, request) {
  const out = [];
  while (a <= b) {
    const two = losesLater(words, [a, b], (i) => cut.has(i), request);
    if (!two) break;
    for (let i = a; i <= two.late[1]; i++) cut.delete(i);
    out.push({ ...two, back: [a, two.late[1]] });
    a = two.late[1] + 1;
  }
  return out;
}
/** 说给 AI 听：哪两处说法不一样 */
export const bothKept = (words, { early, late }) => {
  const say = ([a, b]) => `${words[a].s.toFixed(1)} 秒「${words.slice(a, b + 1).map((w) => w.w).join('')}」`;
  return `${say(early)}和 ${say(late)}`;
};

/**
 * 把通读的结果用到剪辑稿上，返回 { doc, changes: [{ cut: [[a, b]…], back: [[a, b]…], why }], refused: [[a, b]…], held: [{ early, late }…] }。
 * before 是这次剪之前的稿子：以前就删掉的不加回来。用户说不要删的、整处都是正常词或回答的（items 里标了 keep）不删。
 * keep：用户要一直留着的词，碰到的整处都不删；没传就看 request 里点名留的。cutOnly：只补删，不加回。laterWins：删后说的、留先说的那种不执行，两处都留着（见 losesLater）；压时长清残句时不用
 */
export function applyReview(words, doc, before, fixes, { items = [], request = '', keep, asked = () => false, cutOnly = false, laterWins = true } = {}) {
  const cut = new Set(doc.cutWords);
  const old = new Set(before.cutWords);
  const label = new Map();
  for (const it of items) if (it.words) for (let i = it.words[0]; i <= it.words[1]; i++) if (it.likely !== 'keep' || !label.has(i)) label.set(i, it);
  const junk = (i) => ['filler', 'weak'].includes(label.get(i)?.kind) && label.get(i).likely !== 'keep';
  const runs = (list) => list.reduce((out, i) => { if (out.at(-1)?.[1] === i - 1) out.at(-1)[1] = i; else out.push([i, i]); return out; }, []);
  const each = (r, fn) => span({ a: r[0], b: r[1] }).every(fn);
  const refused = [];
  const changes = fixes.map((f) => ({ why: f.why, back: cutOnly ? [] : runs(f.keep.filter((i) => cut.has(i) && !old.has(i) && !junk(i))).filter((r) => !asked(r)), cut: [] }));
  for (const c of changes) for (const r of c.back) for (const i of span({ a: r[0], b: r[1] })) cut.delete(i);
  fixes.forEach((f, n) => {
    const kept = new Set(f.keep);
    for (const r of runs(span(f).filter((i) => !kept.has(i)))) {
      if (each(r, (i) => cut.has(i))) continue;
      if ((keep ? !each(r, (i) => !keep.has(i)) : userForbids(request, words, r)) || each(r, (i) => label.get(i)?.likely === 'keep')) { refused.push(r); continue; }
      changes[n].cut.push(r);
      for (const i of span({ a: r[0], b: r[1] })) cut.add(i);
    }
  });
  const held = [];
  if (laterWins) {
    // 等所有改动都定下来再看：前面那处也被删了，就不算冲突
    const mine = fixes.map((f) => runs(span(f).filter((i) => !f.keep.includes(i) && cut.has(i) && !old.has(i))));
    mine.forEach((list, n) => {
      for (const r of list) {
        if (asked(r)) continue;
        const two = restoreLater(words, r, cut, request);
        if (!two.length) continue;
        held.push(...two);
        const was = new Set(doc.cutWords);
        const back = two.flatMap((x) => span({ a: x.back[0], b: x.back[1] }));
        if (cutOnly) for (const i of back) if (was.has(i)) cut.add(i);
        changes[n].cut = changes[n].cut.flatMap(([a, b]) => runs(span({ a, b }).filter((i) => cut.has(i))));
        changes[n].back.push(...runs(back.filter((i) => was.has(i) && !cut.has(i))));
        changes[n].why = ''; // 原来的理由说的是要删，已经没照做
      }
    });
  }
  return { doc: normalizeDoc({ ...doc, cutWords: [...cut] }, words.length), changes: changes.filter((c) => c.cut.length || c.back.length), refused, held };
}
