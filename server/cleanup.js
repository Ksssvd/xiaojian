// 废话 / 重录识别（纯函数，不调模型）：给文字稿页标注"有把握"和"待你定"，也给 AI 当参考。
// 原则：拿不准的一律只标出来，不自动删。
import { cutSpans, gapRange, normalizeDoc, spansIn, withPace, DEFAULT_PACE, PACES } from '../web/edl.js';

const PUNCT = /[\s，。！？；：、,.!?;:…—~～"'“”‘’（）()]/g;
const SENT_END = /[。！？!?；;，,]$/;
export const core = (t) => String(t).replace(PUNCT, '').toLowerCase();
/** 核对原文用：同样不看标点和空格，但数字里的点和冒号要留着，3.5% 和 35% 不是一回事 */
export const exact = (t) => core(String(t).replace(/\s/g, '').replace(/(?<=\d)[.:：](?=\d)/g, '·'));

const STRONG = /^[嗯呃额唔]+$/; // 几乎只会是语气词的字
const WEAK = new Set(['那个', '这个', '就是', '就是说', '然后', '然后呢', '反正', '的话', '怎么说呢', '对吧', '是吧', '啊', '哎', '诶', '呀', '哦', '那么']);
export const CORRECTION = /不对|不是|重来|重新|说错|再来|口误|错了/;
const QUESTION = /吗$|(?:哪个|哪里|哪儿|谁|什么|多少|几个|是不是|对不对)$/;
const FULL_STOP = /[。！？!?]$/;
/** 量出来超过这么长就算长停顿。转写常把前一个字的结尾拖长，量到的停顿比实际短（8 位朗读者实测多在 0.1 秒左右，有的更多），所以比听感上的 0.7 秒定低一些 */
export const LONG_PAUSE = 0.5;

/** 文字稿换上用户改过的字，词序号不变 */
export const withFixes = (words, fixes) => words.map((w, i) => (fixes?.[i] === undefined ? w : { ...w, w: fixes[i] }));

/** 第 i 个词前面那句是不是问句（中间隔着"嗯"也算）：是的话，这里就是在回答 */
function afterQuestion(words, i) {
  let k = i - 1;
  while (k >= 0 && STRONG.test(core(words[k].w))) k--;
  if (k < 0) return false;
  if (/[？?]$/.test(words[k].w)) return true;
  let text = '';
  for (let j = k; j >= 0 && text.length < 6 && (j === k || !SENT_END.test(words[j].w)); j--) text = core(words[j].w) + text;
  return (SENT_END.test(words[k].w) || words[i].s - words[k].e > 0.3) && QUESTION.test(text);
}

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

/**
 * 疑似重录 / 重说：和后面 3 句内某句开头一样，或几乎一样。只是字面像，都不建议直接删；说错改口由通读（readthrough.js）看意思决定。
 *   ask   很像，要看意思
 *   keep  原样重复、没有改口，或加了字再说一遍：多半是强调，默认留着
 */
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
      if (!prefix && !(len >= 5 && similarity(p.text, q.text) >= 0.7)) continue;
      // 中间隔着的话都是"不对，重来"这类，就连着一起算；隔着正文就只算前一遍
      const between = cl.slice(i + 1, j);
      const allFix = between.every((c) => !c.text || CORRECTION.test(c.text));
      const same = q.text === p.text;
      const differ = factsOf(p.text) !== factsOf(q.text);
      const keep = !(allFix && between.length) && (same || len < 4 || q.text.endsWith(p.text) || p.text.endsWith(q.text));
      out.push({
        a: p.a, b: allFix ? q.a - 1 : p.b, keep: [q.a, q.b], risky: differ || same, likely: keep ? 'keep' : 'ask', ...(differ ? { differ: true } : {}),
        reason: differ ? '和后面一句很像，但数字或"不/没"不一样，请听一下再决定'
          : same ? '和后面一句一模一样，可能是重说，也可能是故意强调'
            : prefix ? '话没说完又从头说了一遍，像是重说' : '和后面一句很像但不完全一样：说的是同一件事才算重说，是两件事就都留着',
      });
      break;
    }
  }
  return out;
}

const NO_CUT = /(?:别|不要|不用|不能|不许|不必|先不)(?:把[^，]{1,30}?|[^，]{0,4})(?:删|剪|去|动|碰|拿|砍)|(?<![不别]|不要|不用|不用再|不必|不需要|取消)(?:保留|留着|留下|要留)|(?<!不)[必得须]留/;
const DO_CUT = /删|剪掉|剪了|去掉|拿掉|砍|不要/;
/** 用户的话拆成短句，引号里的标点不算断句 */
const phrases = (text, marks = false) => String(text ?? '').replace(/[“「"『]([^”」"』]*)[”」"』]/g, (_, q) => (marks ? `“${core(q)}”` : core(q))).split(/[，。；！？\n,;!?]+/).filter(Boolean);
/** 用户这段话里，说的是 src 这条素材的部分。list 是所有素材；unnamed：没点名是哪条的话算不算（默认只有一条素材时才算）；marks：引号留着 */
export function aboutSource(text, src, list, unnamed = list.length < 2, marks = false) {
  let on = unnamed;
  return phrases(text, marks).filter((p) => {
    const named = list.filter((v, i) => new RegExp(`(?<![a-z0-9])${v.id}(?!\\d)`, 'i').test(p) || p.includes(`第${'一二三四五六七八九'[i]}条`) || p.includes(`第${i + 1}条`) || (v.name && p.includes(v.name.replace(/\.\w+$/, ''))));
    if (/[两几每]条|所有素材|全部素材/.test(p)) on = true;
    else if (named.length) on = named.includes(src);
    return on;
  }).join('，');
}
/** 用户这段话是不是明确要删第 a..b 个词这一处。同样的词有好几处时，要连着旁边的词说，或者说"都删" */
export function userAllows(text, words, [a, b], kind = '') {
  const textAt = (i, j) => exact(words.slice(Math.max(0, i), j + 1).map((w) => w.w).join(''));
  const want = textAt(a, b);
  const others = words.flatMap((_, i) => (i !== a && textAt(i, i + b - a) === want ? [i] : []));
  const points = (p, i) => (i > 0 && p.includes(textAt(i - 1, i + b - a))) || (i + b - a + 1 < words.length && p.includes(textAt(i, i + b - a + 1)));
  let ok = false;
  for (const raw of phrases(text)) {
    const p = exact(raw);
    const twice = kind === 'retake' && /重复|[一两二]遍|强调/.test(p);
    if (!p.includes(want) && !twice) continue;
    const here = points(p, a);
    const elsewhere = !here && others.some((i) => points(p, i));
    if (elsewhere) continue;
    if (NO_CUT.test(p) && !/只(?:保)?留/.test(p)) return false;
    if (!twice && !saysItself(p, want)) continue; // "三点那句前面的都删掉"：没说要删三点
    if ((DO_CUT.test(p) || /只(?:保)?留/.test(p)) && (here || twice || !others.length || kind === 'retake' || /所有|全部|都|每/.test(p))) ok = true;
  }
  return ok;
}

const REST = /(?:其他|其它|其余|别的|剩下|剩余)[^，]{0,3}$/;
const GENERIC = /开头|结尾|最后|前面|后面|中间|其他|其它|其余|别的|剩下|停顿|语气词|口头禅|内容|意思|重复|强调|问题|回答|视频|素材|口播|[这那哪每一二两三几第][个句段处条遍些]?|地方|的|了|都|也|就|不|要|别|请|把|说|讲|话|我|是|里|在|和/g;
const AMOUNT = /^[零一二两三四五六七八九十百千万\d·:]+(?:点半?|[点:]\d+分?|号|月|日|天|周|年|块|元|万|斤|公斤|克|米|折|岁|倍|成|小时|层|楼|度|%)$/; // "三点那句别删"：时间、数量也是具体内容
const NAMED_AFTER = /(?:^|除了?|[句段处词个遍的把是说讲到删剪动去碰拿留着里和跟条、])$/;
const NAMED_BEFORE = /^(?:$|[这那句段处词和跟、都也就还请要得须必不别先千一保留里删剪动去砍拿碰了可能随取恢加放找补])/;
const LET_CUT = /(?:不用|不必|不需要|别|取消)(?:再)?(?:保留|留)着?|(?:可以|能|随便|都)(?:再|也|都|一起|直接)*(?:删|剪|去|拿|砍)|删|剪掉|剪了|去掉|拿掉|砍|不要(?!删|剪|动|去|碰|拿|砍)/;
const EDGE_BEFORE = /(?:从|由|自|(?<![说讲提念聊])[到至]|(?:从|由|一直).*到|挨着|靠近)(?:(?:第.|s\d+)(?:条|段)?的?)?(?:[说讲提]到?)?$/;
const SIDE = '(?:(?<![然最目当提])前(?!者|提)|(?<![然最])后(?!来|悔)|之间|中间|当中|以外|之外|以内|开始|开头|(?<!一)起(?!来)|往下|往上|为止|结束|结尾|[上下][面边一]|旁边|左边|右边|附近|周围|紧接|挨着)';
const EDGE_AFTER = new RegExp(`${SIDE}|^[^，]{0,4}[到至]`);
const WITH_SIDE = new RegExp(`(?:和|跟|以及|还有|连同|连着?)(?:它|他)?的?${SIDE}(?!间).*$`); // "三点那句和后面那句都删了"：三点也是要删的
/** 这句话里第 i..end 个字只是用来指位置的（"三点那句前面的""从三点到四点"），不是说它本身。分不清的也算指位置 */
function onlyMarks(p, i, end) {
  if (EDGE_BEFORE.test(p.slice(0, i))) return true;
  const after = p.slice(end).split(/删|剪|去掉|拿掉|砍/)[0];
  return EDGE_AFTER.test(/之间|中间|当中/.test(after) ? after : after.replace(WITH_SIDE, ''));
}
/** 这句话里提到 want 的地方，至少有一处说的是它本身 */
const saysItself = (p, want) => { for (let x = p.indexOf(want); x >= 0; x = p.indexOf(want, x + 1)) if (!onlyMarks(p, x, x + want.length)) return true; return false; };
/** 用户这段话里点名说可以删的词。问句（"能删吗"）不算，只拿来指位置的（"三点那句前面的都删掉"）也不算 */
export const releasedWords = (text, words) => namedWords(text, words, (p) => (NO_CUT.test(p) || BACK_IN.test(p) || /[吗么呢]$|不能|不可以/.test(p) ? null : LET_CUT.exec(p)), onlyMarks);
const POINT_TAIL = /(?:(?:那|这)?(?:一)?(?:句话?|里|儿|段|处|个?地方)|的(?:时候|地方|那?句))$/;
/** "四点那句""第5秒"指的是哪里 → [第一个词, 最后一个词]。原话里有好几处、或找不到，返回 null */
function pointAt(raw, words) {
  const t = exact(raw).replace(/^(?:说到?|讲到?|到|第)+/, '').replace(POINT_TAIL, '').replace(/^的|的$/g, '');
  const [, m, s] = /^(?:(\d+)分钟?)?(?:(\d+(?:·\d+)?)秒?)?$/.exec(t) || [];
  if ((m || s) && /[秒分]/.test(t)) {
    const sec = Number(m || 0) * 60 + Number((s || '0').replace('·', '.'));
    const i = words.findIndex((w) => (w.s + w.e) / 2 >= sec);
    return i < 0 ? null : [i, i - 1]; // 落在两个词之间
  }
  if (!t) return null;
  const at = words.flatMap((w, i) => [...exact(w.w)].map(() => i));
  const text = words.map((w) => exact(w.w)).join('');
  const x = text.indexOf(t);
  if (x < 0 || text.indexOf(t, x + 1) >= 0 || (x && at[x - 1] === at[x])) return null;
  return [at[x], at[x + t.length - 1]];
}
/** 用户明确说了起止或剪掉哪一截（"从四点开始拼""剪掉四点之前的"）：返回他不要的词，其中只用来指头尾的那几个词记在 edge 里。说的是字幕、停顿，或指不准是哪里的不算 */
export function rangedOut(text, words) {
  const out = new Set();
  out.edge = new Set();
  const edge = ([a, b]) => { for (const i of range(a, b + 1)) out.edge.add(i); };
  const drop = (a, b) => { for (const i of range(Math.max(0, a), Math.min(words.length, b + 1))) out.add(i); };
  for (const raw of phrases(text)) {
    const p = raw.replace(/\s+/g, '');
    if (/字幕|卡片|调色|配乐|音乐|动画|停顿|空白|说错|讲错|[吗么呢]$/.test(p) || NO_CUT.test(p.replace(/只?(?:保留|留着|留下)/g, ''))) continue;
    const cut = /删|剪掉|剪了|去掉|拿掉|砍|不要/.test(p);
    let m = /(?:从|由)(.+?)(?:开始|起|往后)?(?:一直)?到(.+?)(?=(?:结束|为止|这段|那段|的|之间|都|全|删|剪|去掉|拼|接|用|留|就|$))/.exec(p);
    let [a, b] = m ? [pointAt(m[1], words), pointAt(m[2], words)] : [];
    if (m) {
      if (a && b && a[0] <= b[1]) { if (cut) { drop(a[0], b[1]); edge(a); edge(b); } else { drop(0, a[0] - 1); drop(b[1] + 1, words.length); } }
      continue;
    }
    if ((m = /(?:从|由)(.+?)(?:开始|起|往后|之后|以后)(.*)$/.exec(p)) && (!m[2] || cut || /拼|接|留|要|用|剪|截|放|播/.test(m[2]))) {
      a = pointAt(m[1], words);
      if (a) { if (cut) { drop(a[0], words.length); edge(a); } else drop(0, a[0] - 1); }
      continue;
    }
    // "四点之前的内容剪掉""剪掉四点之前的""只留四点之后的"
    m = /^(?:.*(?:删掉?|剪掉?|去掉|拿掉|砍掉?|不要|只要|只留|只?保留|把|将|条|的))?(.+?)(?:之|以)?(前|后)面?(?:的|都|全|那|内容|部分|话|删|剪|去|不|$)/.exec(p);
    const keep = /只要|只留|只?保留/.test(p);
    b = m && (cut || keep) && pointAt(m[1], words);
    if (!b) continue;
    if ((m[2] === '前') === cut) drop(0, b[0] - 1); else drop(b[1] + 1, words.length);
  }
  return out;
}
/** 用户说之前要留的都不用留了，没点名是哪句 */
export const releasesAll = (text) => phrases(text).some((p) => !/[吗么呢]$/.test(p) && /^(?:之前|刚才|原来|我|说过?|要|让|留|你|的|那些|那几句|内容|话|现在|别删|不要删|保留|留着|恢复|加回来?|全部|所有|也)*(?:都|全)(?:可以|能|随便)(?:删|剪)|^(?:都|全部|全)?不用(?:再)?(?:保留|留)(?:了|着了)?$|^随便(?:删|剪)/.test(p));
const BACK_IN = /恢复|加回|放回|还原|找回|补回|留回|要回/;
/** 用户点名要加回来的词 */
export const restoredWords = (text, words) => namedWords(text, words, (p) => (/别|不要|不用/.test(p) ? null : BACK_IN.exec(p)));
/**
 * 用户这段话里点名不要删的是哪些词，返回词序号的集合。加没加引号都算：
 * 从"不要删"前后找和原话一字不差的部分，四个字以上就算；更短的要前后都断开（"晚安那句别删"），免得碰巧撞上一个常用词。
 */
export const protectedWords = (text, words) => namedWords(text, words, (p, next) => {
  const but = /(?<=除了?)(?!了)(?:(?!其他|其它|其余|别的|剩下|以外|之外|都).)+/.exec(p); // "除了三点那句，其他都删"
  if (but && DO_CUT.test(p + next) && !NO_CUT.test(p + next)) return but;
  return /只(?:保|要)?留/.test(p) ? null : NO_CUT.exec(p);
});
function namedWords(text, words, find, skip = () => false) {
  const at = words.flatMap((w, i) => [...exact(w.w)].map(() => i)); // 第几个字 → 第几个词
  const script = [...words.map((w) => exact(w.w)).join('')];
  const heard = script.join('');
  const quotes = [...String(text ?? '').matchAll(/[“「"『]([^”」"』]+)[”」"』]/g)].map((m) => exact(m[1])).filter(Boolean);
  const list = phrases(text).map(exact);
  const out = new Set();
  const whole = (x, len) => (x === 0 || at[x - 1] !== at[x]) && (x + len === at.length || at[x + len - 1] !== at[x + len]);
  const keep = (want, n, aligned) => {
    for (let x = heard.indexOf(want); x >= 0; x = heard.indexOf(want, x + 1)) {
      if (aligned && !whole(x, want.length)) continue;
      let from = x;
      // "下午停业，明天照常不要删"：前面几个短句和原话正好接着，是一起说的
      for (let k = n - 1; k >= 0 && list[k].length > 1 && heard.slice(0, from).endsWith(list[k]); k--) from -= list[k].length;
      for (let c = from; c < x + want.length; c++) out.add(at[c]);
    }
  };
  list.forEach((p, n) => {
    const m = find(p, list[n + 1] || '');
    if (!m) return;
    let head = p.slice(0, m.index).split(/删掉?|剪掉|剪了|去掉|拿掉|砍掉?/).at(-1);
    if (!p.slice(0, m.index) && !p.slice(m.index + m[0].length).replace(/[了吧掉]/g, '') && list[n - 1] && !DO_CUT.test(list[n - 1])) head = list[n - 1]; // "三点那句，别删"
    if (REST.test(head) || /^别的/.test(p.slice(m.index))) return; // "其余不要动"：点名的那处反而是要删的
    head = head.replace(/.*(?:其他|其它|其余|别的)/, '');
    const tail = p.slice(m.index + m[0].length);
    const about = head + m[0] + (/删|剪掉|去掉|拿掉|砍/.test(tail) ? '' : tail);
    for (const q of quotes) for (let x = about.indexOf(q); x >= 0; x = about.indexOf(q, x + 1)) if (!skip(about, x, x + q.length)) { keep(q, n, q.length < 2); break; }
    for (let i = 0, end = 0; i < about.length; i++) {
      let len = 0;
      while (i + len < about.length && heard.includes(about.slice(i, i + len + 1))) len++;
      if (i + len <= end) continue;
      end = i + len;
      const want = about.slice(i, end);
      if (skip(about, i, end)) continue;
      const own = AMOUNT.test(want) ? want.length : want.replace(GENERIC, '').length;
      if (len >= 4 && own > 1) keep(want, n, false);
      else if ((own > 1 || STRONG.test(want)) && NAMED_AFTER.test(about.slice(0, i)) && NAMED_BEFORE.test(about.slice(end))) keep(want, n, true);
    }
  });
  return out;
}

/** 第 a..b 个词里有没有用户说了不能删的 */
export function userForbids(text, words, [a, b]) {
  const kept = protectedWords(text, words);
  return range(a, b + 1).some((i) => kept.has(i));
}

/** 紧挨着把同样的几个词说了两遍："AI 剪辑，AI 剪辑现在已经…"（只看两个字以上的） */
export function findRepeats(words) {
  const t = words.map((w) => exact(w.w));
  const out = [];
  for (let i = 0; i < t.length; i++) {
    for (let k = Math.min(8, Math.floor((t.length - i) / 2)); k >= 1; k--) {
      const text = t.slice(i, i + k).join('');
      if ([...text].length < 2 || STRONG.test(text) || !t.slice(i, i + k).every((x, j) => x && x === t[i + k + j])) continue;
      const last = words[i + k - 1];
      const gap = words[i + k].s - last.e;
      if (gap > 5) continue;
      const stop = SENT_END.test(last.w);
      // "是看收藏。收藏高说明……"：前一句的结尾正好是后一句的开头，不是重说
      if (FULL_STOP.test(last.w) && i > 0 && !SENT_END.test(words[i - 1].w) && words[i].s - words[i - 1].e <= 0.5) continue;
      const goesOn = !SENT_END.test(words[i + 2 * k - 1].w);
      const likely = stop && !(goesOn && [...text].length >= 4 && !FULL_STOP.test(last.w)) ? 'keep' : 'ask';
      out.push({ a: i, b: i + k - 1, keep: [i + k, i + 2 * k - 1], risky: false, likely, reason: `「${text}」连着说了两遍，${likely === 'keep' ? '多半是强调，也可能是口吃' : '像是口吃或重说，也可能是强调'}` });
      i += k - 1;
      break;
    }
  }
  return out;
}

const NEAR = 0.15; // 两个词挨得这么近，算连着说的
/**
 * 口头禅还是正常词：cut 前后都断开、单独一个"那个，"；keep 问句后面的（"你要哪个？这个"是回答），
 * 或者和旁边的词连成一个意思，删了句子就变了（"那个时候""靠近地铁的那个""最难的就是发酵"）；其余 ask
 */
function weakUse(words, i, last = i) {
  const t = core(words.slice(i, last + 1).map((w) => w.w).join(''));
  const prev = words[i - 1];
  const next = words[last + 1];
  const before = prev ? words[i].s - prev.e : 9;
  const after = next ? next.s - words[last].e : 9;
  const stop = SENT_END.test(words[last].w) || /、$/.test(words[last].w);
  const cutOff = !prev || before >= 0.25 || SENT_END.test(prev.w);
  if (afterQuestion(words, i)) return 'keep';
  if (cutOff && !/[？?]$/.test(words[last].w) && after >= (stop ? 0.1 : 0.4)) return 'cut';
  const joinedBefore = !!prev && before < NEAR && !SENT_END.test(prev.w) && !STRONG.test(core(prev.w));
  const joinedAfter = !!next && after < NEAR && !stop && !STRONG.test(core(next.w));
  if (t === '那个' || t === '这个') {
    if (joinedAfter && !WEAK.has(core(next.w)) && !/^[我你您他她它咱]/.test(core(next.w))) return 'keep';
    if (joinedBefore && (stop || after >= 0.25) && /的$/.test(core(prev.w))) return 'keep';
  }
  // "最难的就是发酵""就是因为……"；别处夹着的"就是"口语里多半是口头禅，说不准
  if (t === '就是' && joinedAfter && ((joinedBefore && /的$/.test(core(prev.w))) || /^因为/.test(core(next.w)))) return 'keep';
  return 'ask';
}

/** AI 删掉、但不属于语气词 / 口头禅 / 重录 / 重复的正文，需要用户核对。"重录"里数字或"不/没"和后一遍不同的，也要核对 */
export function contentCuts(words, cutWords, items) {
  const explained = new Set();
  for (const it of items) if (it.words && it.kind !== 'content' && !it.differ && it.likely !== 'keep') for (let i = it.words[0]; i <= it.words[1]; i++) explained.add(i);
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
 * AI 这次删掉的词里，除了"建议删"的和语气词，其余每一处都要请模型核对，一处不漏：
 *   maybe   拿不准的（像重说、夹在句子里的口头禅）：item 是对应的标注
 *   content 正文
 */
export function reviewCuts(words, cutWords, items) {
  const of = new Map();
  for (const it of items) if (it.words) for (const i of range(it.words[0], it.words[1] + 1)) { const l = it.kind === 'filler' && it.likely === 'ask' ? 'cut' : it.differ ? 'keep' : it.likely; if (l === 'cut' || !of.has(i)) of.set(i, { it, l }); }
  const runs = [];
  for (const i of [...cutWords].sort((a, b) => a - b)) {
    const { it = null, l = 'keep' } = of.get(i) || {};
    if (l === 'cut') continue;
    const maybe = l === 'ask' ? it : null;
    const last = runs.at(-1);
    if (last && last.b === i - 1 && last.item === maybe) last.b = i; else runs.push({ a: i, b: i, item: maybe });
  }
  const gone = new Set(cutWords);
  // answer：问题还留着，后面的回答删了
  const answer = (a) => { let k = a - 1; while (k >= 0 && STRONG.test(core(words[k].w))) k--; return k >= 0 && !gone.has(k) && afterQuestion(words, a); };
  return { maybe: runs.filter((r) => r.item), content: runs.filter((r) => !r.item).map((r) => ({ ...r, answer: answer(r.a) })) };
}

/** 这份稿子里还留着的每句话：[[a, b]]，按句末标点、长停顿和删掉的词断开 */
export function sentencesLeft(words, cutWords) {
  const cut = new Set(cutWords);
  const out = [];
  let a = -1;
  words.forEach((w, i) => {
    if (cut.has(i)) { a = -1; return; }
    if (a < 0) { a = i; out.push([i, i]); }
    out.at(-1)[1] = i;
    if (/[。！？!?；;]$/.test(w.w) || (words[i + 1] && words[i + 1].s - w.e > 1)) a = -1;
  });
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
  let skip = -1;
  words.forEach((w, i) => {
    if (i <= skip) return;
    const t = core(w.w);
    // "额"常是"销售额、金额"被拆开的半个词：和前后的字连着说就不算语气词
    const glued = /额|唔/.test(t) && ((i > 0 && w.s - words[i - 1].e < 0.12 && !SENT_END.test(words[i - 1].w)) || (i < words.length - 1 && words[i + 1].s - w.e < 0.12 && !SENT_END.test(w.w)));
    if (STRONG.test(t) && !glued) {
      // 前后都有明显停顿的单独一声"嗯"，可能是在回答，不能当废话
      const before = i === 0 ? 9 : w.s - words[i - 1].e;
      const after = i === words.length - 1 ? 9 : words[i + 1].s - w.e;
      const asked = afterQuestion(words, i) && !/^[呃额]/.test(t); // 前一句是问句，这声就是回答
      const answer = asked || (before > 0.6 && after > 0.6) || [...t].length > 1;
      out.push({ id: `w${i}`, kind: 'filler', sure: !answer, likely: asked ? 'keep' : answer ? 'ask' : 'cut', words: [i, i], reason: answer ? '单独一声，可能是回答，请确认' : '语气词' });
      return;
    }
    // "就是说""然后呢"有时被转写拆成两截
    const next = words[i + 1];
    const last = next && !SENT_END.test(w.w) && next.s - w.e < NEAR && WEAK.has(t + core(next.w)) ? i + 1 : i;
    if (last > i || WEAK.has(t)) {
      skip = last;
      out.push({ id: `w${i}`, kind: 'weak', sure: false, likely: weakUse(words, i, last), words: [i, last], reason: '可能是口头禅，也可能有实际意思' });
    }
  });
  // 连着几个口头禅、语气词（"就是说，那个，""嗯……那个……"）是在想词，当一处看：整串两头都断开就都是废话。只有"这个，那个，"是在列举
  for (let k = 0; k < out.length; k++) {
    const from = k;
    while (out[k + 1]?.words[0] === out[k].words[1] + 1) k++;
    const open = (it) => { const [a] = it.words; return a === 0 || SENT_END.test(words[a - 1].w) || words[a].s - words[a - 1].e >= 0.25; };
    const shut = (it) => { const b = it.words[1]; return it.kind === 'filler' || /[，,、。…]$/.test(words[b].w) || (words[b + 1]?.s ?? Infinity) - words[b].e >= 0.4; };
    const all = out.slice(from, k + 1);
    const run = all.slice(Math.max(0, all.findIndex(open)), all.findLastIndex(shut) + 1); // 两头连着正文的不算进来
    const texts = new Set(run.map((it) => core(words.slice(it.words[0], it.words[1] + 1).map((w) => w.w).join(''))));
    if (texts.size > 1 && open(run[0]) && run.every((it) => it.likely !== 'keep') && [...texts].some((t) => /^(就是|就是说|怎么说呢|然后|然后呢|反正)$/.test(t) || (/^[这那]个$/.test(t) && run.some((it) => it.kind === 'filler')))) for (const it of run) it.likely = 'cut';
  }
  const taken = new Set();
  for (const r of [...findRetakes(words), ...findRepeats(words)]) {
    // 同一处只标一次
    if (taken.has(r.a) || taken.has(r.b)) continue;
    for (let i = r.a; i <= r.b; i++) taken.add(i);
    out.push({ id: `r${r.a}`, kind: 'retake', sure: false, words: [r.a, r.b], keep: r.keep, risky: r.risky, likely: r.likely, ...(r.differ ? { differ: true } : {}), reason: r.reason });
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

/** 哪些地方的原文正好是 want：[[a, b]]，只看 at 秒前后 15 秒 */
function locate(words, texts, want, at) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (Math.abs(words[i].s - at) > 15 || !core(texts[i])) continue;
    let text = '';
    for (let k = i; k < words.length && exact(text).length < want.length; k++) {
      text += texts[k];
      if (exact(text) === want) out.push([i, k]);
    }
  }
  return out;
}

const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);
/** 第 i 处停顿两侧的词删了几边：0 都在 / 1 只删一边 / 2 都删了。片头片尾只有一侧有词，删了算 1 */
export function cutSides(cut, i, n) {
  return (i >= 0 && cut.has(i) ? 1 : 0) + (i + 1 < n && cut.has(i + 1) ? 1 : 0);
}

/**
 * 按要求修改剪辑稿（AI 的"剪口播"工具用），返回 { doc, warnings, held }。只改点名的部分，其余照旧。
 * clean：删有把握的语气词；maxPause：超过这么长的停顿压成短气口（有声音没识别出字的除外）；
 * cut / restore：[{ start, end, text }] 原始时间轴，按词的中点归属，时间偏一点也不会切到半个字；
 * 给了 text（要删的原文）就核对：原文和时间必须指同一处，对不上就报错、什么都不剪，不猜。
 * 用户改过错字的地方，按改后的字或原来识别的字写都算对。
 * cut 也可以写 { id: "12-15" }（第 12 到 15 个词），只认系统列出来过的：检测提示里的候选，和现在还留着的整句。
 * 正常词 / 强调 / 回答，单独点名也不删，记在 held 里；asked（用户点名要删的原话，调用方核实过）里说到了才删。
 * keep：用户点名不要删的词（protectedWords），语气词也一样留着，asked 说到的除外。
 * keepPauses：[{ start, end }] 用户说是故意留的停顿，不压，以后也一直留着；传空列表就把以前这样留的（keptPauses）都放开，
 * 用户在文字稿页自己留的、有说话声的都不动。
 * autoGaps：以前由 maxPause 压掉的停顿（不是用户点的），放宽 maxPause 时这些可以放回来；返回里带上新的一份。
 */
export function editDoc(doc, words, duration, loud, { clean = false, maxPause, pace, cut, restore, asked = () => false, keep = new Set(), keepPauses, keptPauses = [], autoGaps = [] } = {}) {
  const cutWords = new Set(doc.cutWords);
  const cutGaps = new Set(doc.cutGaps);
  let pads = doc.pads || [];
  // 点名留过画面、定过边界的停顿不算自动压的（旧成片的记录里可能混着）
  const auto = new Set(autoGaps.filter((i) => cutGaps.has(i) && !pads.some((p) => p.i === i) && !spansIn(doc, gapRange(words, i, duration)).length));
  const speech = new Set(loud?.speech || []);
  const warnings = [];
  const held = [];
  let keepSpans = doc.keepSpans || [];
  const heard = words.map((w) => w.w);
  const now = withFixes(words, doc.fixes);
  const shown = now.map((w) => w.w);
  const items = clean || cut?.length ? analyze(now, duration, loud) : [];
  const label = new Map(); // 词 → 标注。建议删的那一段里夹着的正常词，跟着整段走
  for (const it of items) if (it.words) for (const i of range(it.words[0], it.words[1] + 1)) if (it.likely === 'cut' || !label.has(i)) label.set(i, it);
  /** 一处要删的范围里，除了废话就只剩正常词：正常词留下 */
  const protect = (all) => {
    const mine = all.filter((i) => keep.has(i) && !cutWords.has(i) && !asked([i, i]));
    for (const i of mine) {
      if (held.at(-1)?.b === i - 1) held.at(-1).b = i;
      else held.push({ a: i, b: i, reason: '用户说了不要删' });
    }
    const list = all.filter((i) => !mine.includes(i));
    const normal = list.filter((i) => label.get(i)?.likely === 'keep' && !cutWords.has(i) && !asked(label.get(i).words, label.get(i).kind));
    if (!normal.length || list.some((i) => !label.has(i))) return list;
    for (const i of normal) {
      const { kind } = label.get(i);
      if (held.at(-1)?.b === i - 1) held.at(-1).b = i;
      else held.push({ a: i, b: i, reason: kind === 'retake' ? '原样重复、没有改口，多半是强调' : afterQuestion(now, i) ? '前一句是问句，这是回答' : '和旁边的词连成一个意思，不是口头禅' });
    }
    return list.filter((i) => !normal.includes(i));
  };
  const listed = new Set(cut?.some((r) => r?.id !== undefined) ? [...items.filter((it) => it.words && it.likely !== 'keep').map((it) => it.words), ...sentencesLeft(now, doc.cutWords)].map((r) => r.join('-')) : []);
  /** drop：这些范围是要删的，里面点名留过的画面也一起删 */
  const hits = (list, drop) => {
    const out = [];
    for (const r of Array.isArray(list) ? list : []) {
      let found;
      if (r?.id !== undefined) {
        const [, from, to] = /^(\d+)-(\d+)$/.exec(String(r.id)) || [];
        if (!to || Number(from) > Number(to) || Number(to) >= words.length) throw new Error(`编号不对：${r.id}。只能用工具返回里方括号中的编号`);
        found = range(Number(from), Number(to) + 1);
        if (drop && !listed.has(r.id)) throw new Error(`编号不对：${r.id} 不是列出来过的编号，什么都没剪。这一段是「${found.slice(0, 40).map((i) => shown[i]).join('')}」，确实要删就用 cut 写时间和原文`);
      } else {
        const a = Number(r?.start);
        const b = Number(r?.end);
        if (!(b > a)) throw new Error(`时间范围不对：[${r?.start}, ${r?.end}]`);
        found = words.flatMap((w, i) => ((w.s + w.e) / 2 >= a && (w.s + w.e) / 2 < b ? [i] : []));
        const want = exact(r.text ?? '');
        if (r.text !== undefined && !want) throw new Error(`${a}–${b} 的 text 是空的：照抄这段的原文再调用`);
        const matches = (texts) => exact(found.map((i) => texts[i]).join('')) === want;
        if (want && !matches(shown) && !matches(heard)) {
          // 时间多写、少写一截没关系，但得是同一处：那几个词至少一半落在写的时间里
          const spots = [...new Map([...locate(words, shown, want, a), ...locate(words, heard, want, a)].map((x) => [x.join('-'), x])).values()];
          const here = spots.filter(([x, y]) => Math.min(words[y].e, b) - Math.max(words[x].s, a) >= (words[y].e - words[x].s) / 2);
          if (here.length !== 1) {
            const else_ = spots.filter((x) => !here.includes(x)).slice(0, 3).map(([x, y]) => `${words[x].s.toFixed(2)}–${words[y].e.toFixed(2)}`).join('、');
            throw new Error(`时间和原文对不上，什么都没剪：${a}–${b} 的原文是「${found.map((i) => shown[i]).join('')}」，你写的是「${r.text}」${else_ ? `，它在 ${else_}` : ''}。想清楚要删哪一处，时间和原文一起改对再调用`);
          }
          found = range(here[0][0], here[0][1] + 1);
        }
        if (!found.length) {
          const before = JSON.stringify(keepSpans);
          if (drop) keepSpans = cutSpans(keepSpans, a, b);
          if (before === JSON.stringify(keepSpans)) warnings.push(`${a}–${b} 里没有文字，没有删到内容`);
          continue;
        }
      }
      if (drop) {
        const all = found.length;
        found = protect(found);
        if (!found.length) continue;
        if (found.length === all) keepSpans = cutSpans(keepSpans, words[found[0]].s, words[found.at(-1)].e);
      }
      out.push(...found);
    }
    return out;
  };
  if (clean) for (const it of items) if (it.kind === 'filler' && it.sure && !keep.has(it.words[0])) cutWords.add(it.words[0]);
  for (const i of hits(cut, true)) cutWords.add(i);
  const back = new Set(hits(restore));
  for (const i of back) {
    cutWords.delete(i);
    // 加回来的是连着的一段话：中间的停顿也照原样回来，按秒数自动压掉的除外
    if (back.has(i + 1) && !auto.has(i) && (doc.cutWords.includes(i) || doc.cutWords.includes(i + 1))) cutGaps.delete(i);
  }
  const meant = new Set(doc.keepGaps || []);
  const chosen = new Set(keptPauses.filter((i) => meant.has(i))); // 用户在对话里说要留的；meant 里其余的是用户在文字稿页留的，或有说话声的
  if (Array.isArray(keepPauses)) {
    if (!keepPauses.length) {
      for (const i of chosen) if (!speech.has(i)) { meant.delete(i); chosen.delete(i); }
      const mine = [...meant].filter((i) => !speech.has(i)).length;
      if (mine) warnings.push(`有 ${mine} 处停顿是用户在「文字稿」页自己留的，没有动；不要的话请用户到那里点掉`);
    }
    for (const r of keepPauses) {
      let best = null;
      for (let i = -1; i < words.length; i++) {
        const g = gapRange(words, i, duration);
        const over = Math.min(g.end, Number(r?.end)) - Math.max(g.start, Number(r?.start));
        if (over > 0.05 && over > (best?.over || 0)) best = { i, over };
      }
      if (!best) throw new Error(`${r?.start}–${r?.end} 不是停顿：照抄文字稿里“停顿”那一行的起止时间`);
      meant.add(best.i); chosen.add(best.i); cutGaps.delete(best.i); auto.delete(best.i);
    }
  }
  if (maxPause !== undefined) {
    if (!(Number(maxPause) >= 0.2)) throw new Error('max_pause 至少 0.2 秒');
    for (let i = -1; i < words.length; i++) {
      const g = gapRange(words, i, duration);
      const long = g.end - g.start > Number(maxPause);
      if (long && !speech.has(i) && !cutGaps.has(i) && !meant.has(i)) { cutGaps.add(i); auto.add(i); }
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
  const keepGaps = meant;
  let saved = 0;
  for (const i of speech) {
    const sides = cutSides(cutWords, i, words.length);
    const was = cutSides(new Set(doc.cutWords), i, words.length);
    const g = gapRange(words, i, duration);
    if (cutGaps.has(i)) continue; // 用户自己决定压掉的
    if (sides === 1 && was !== 1) keepGaps.add(i);
    if (sides === 2 && was !== 2) keepGaps.delete(i); // 两边的话都删了，中间不能孤零零剩一段含糊声
    if (keepGaps.has(i) || (maxPause !== undefined && sides === 0 && g.end - g.start > Number(maxPause))) saved++;
  }
  if (saved) warnings.push(`有 ${saved} 处停顿里有声音但没识别出字，为防误删已保留，用户可以在「文字稿」页自己决定`);
  // 点名留的画面整段不要了：为它定的边界也跟着作废，不然两边的话会硬接在一起
  const still = (list, i) => spansIn({ keepSpans: list }, gapRange(words, i, duration)).length;
  pads = pads.filter((p) => !still(doc.keepSpans, p.i) || still(keepSpans, p.i));
  const next = { ...doc, pads, cutWords: [...cutWords], cutGaps: [...cutGaps], keepGaps: [...keepGaps], keepSpans };
  return { doc: normalizeDoc(pace ? withPace(next, words, duration, pace) : next, words.length), warnings, held, autoGaps: [...auto], keptPauses: [...chosen].filter((i) => keepGaps.has(i)) };
}
