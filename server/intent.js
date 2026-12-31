// 用户的话 → 这一轮准不准剪哪一类内容。由程序判断，不靠 AI 记得传参数。
// 原则：明确禁止（别动、别删、取消、只做某事）永远优先于"要剪"；说过"别动"的，之后没再要求剪就一直算数；看不出来才听 AI 的。

const MISTAKE = '说错|讲错|念错|读错|录错|口误|改口|重说|重讲|重录|重来|卡壳|嘴瓢|磕巴|结巴|喊停|说重复|重复说|重复的(?:话|内容|句子)';
const CREW = '闲话|场记|工作人员|录制时';
const WASTE = '废话|啰嗦|啰唆|口水话|没用的话|多余的话|无关的话|跟内容没关系|(?:剪|弄|清理?|收拾|处理)得?(?:干净|利索|利落)|一条龙|精剪|粗剪|剪口播';
const FILLER = '语气词|口头禅|嗯|呃';
const PAUSE = '停顿|空白|静音|气口|没声|紧凑|节奏';
const VERB = '(?:删|剪|去|动|清|处理|改|碰|管|查|找|修|收|压|缩|做|弄|搞|减)';
const NOT = '(?:别|不要|不用|不必|不需要|无需|不想|先不|不许|不能|不准|禁止|不再|不(?=[删剪去动]))';
const CANCEL = '(?:取消|撤销|撤回|放弃|停止|停掉)';
const PART = '(?:其他|其它|其余|别的|剩下|正常)'; // "其他内容别动"：点名的那些还是要剪
/** 这几个词是不是说了"不用管它" */
const negated = (raw, words) => {
  const p = raw.replace(new RegExp(`${NOT}(?:再|去)?${VERB}?(?:到|了)?${PART}.*$`), ''); // "说错的剪掉别动其他的"
  if (new RegExp(`${NOT}把?[^，]{0,8}(?:${words})[^，]{0,4}(?:留|漏)|(?:${words})[^，]{0,4}${NOT}[^，]{0,3}(?:留|漏|放过)`).test(p)) return false; // "别把说错的留着"
  return new RegExp(`${NOT}把?[^，]{0,4}${VERB}[^，]{0,4}(?:${words})|${NOT}把[^，]{0,6}(?:${words})|${CANCEL}[^，]{0,6}(?:${words})|(?:没有|没什么|不是|加回|恢复|保留|留着)(?:那?些|的|什么)?(?:${words})|(?:${words})[^，]{0,6}(?:${NOT}${VERB}|不用|不必|先不|别|不管|保留|留着|留下|加回|放回|恢复|取消|算了|免了|不做|已经|太多了?吧?$|多了)`).test(p);
};
// "剪一下这条口播""把视频剪了"；只剪某一处、只动停顿或顺序的不算
const EDIT = /剪(?:辑|好|一下|一剪|个|下)?(?:这|那|我|的|条|段|个|支|下|一|s\d+)*(?:口播|视频|片子|素材|录像)|(?:口播|视频|片子|素材|这条|这段)(?:都|给我|帮我|再|重新|好好)*(?:剪辑|剪)(?:一下|一剪|好|吧|出来|成片|了)?$/i;
const SPOT = /停顿|空白|静音|气口|没声|语气词|口头禅|开头|结尾|片头|片尾|最[前后]|第\S{0,4}[秒句段分]|\d\s*秒|从.*到|顺序|拼|接起来|剪(?:好|完)了/;
const FORBID = new RegExp(`(?:千万)?${NOT}(?:再|去)?(?:动|改|碰|删|剪)(?:我|的|任何|文字|口播|说的|一点|一句|正文)*(?:内容|话|文字|原话|原文)|(?:内容|话|字|口播|原话|原文)(?:都|全部|全|一个字|一句|一刀|一点)*(?:都|也)?先?${NOT}(?:再)?(?:动|改|碰|删|剪)(?!错)|一(?:个?字|句话?|刀)(?:都|也)${NOT}(?:动|改|碰|删|剪|少)(?!错)|(?:内容|原话|原文)(?:都|全部|全)?(?:保持)?(?:不动|不变|原样|保留)`);
const PARTS = new RegExp(PART);
const THIS_ONE = /[这那第上下前后头]\S{0,3}[句段处个些遍]|〇/; // "三点那句话别删"：只保护那一句
const OTHER = /字幕|调色|色调|滤镜|电影感|黑白|停顿|空白|静音|气口|没声|语气词|口头禅|嗯|呃|卡片|配乐/;
const FINISH = /字幕|调色|色调|滤镜|电影感|黑白|卡片|配乐|音乐|动画|顺序|拼/;
const CUT = /删|剪|去掉|拿掉|砍|缩短|精简|压到/;
const SELECT = /只(?:要|留|保留|剩|截|选)|截取/;
const TARGET = /(?:剪|压|缩|控制|精简)[^，]{0,6}(?:到|成|在|短)|\d+\s*(?:秒|分钟)(?:以内|之内)|缩短|精简/;
const ONLY = /(?<![不一两二三四五几这那每])(?:只|仅仅?|单单|单独|光(?=[收删剪去加调把]))(?![有能是])/;
const JUST = /(?:就行|就好|就可以|就够|即可|就行了|就好了|就可以了)$/;
const THRESHOLD = /(?:超过|大于|多于|长于|超出)|秒(?:钟)?(?:以上|往上)/; // "只收超过 1 秒的停顿"说的是多长才收，不是别的都不做
const BARE_NO = new RegExp(`^(?:都|就|还是|千万|暂时|先)*${NOT}(?:再|去|乱)*(?:动|剪|删|碰|改)(?:了|吧|它|啦|啊|片子|视频|素材|口播|剪辑)*$`);
const BARE_CANCEL = new RegExp(`^(?:都|还是|先|把|刚才|之前|上面|的|要求)*(?:${CANCEL}|算了|作废|不弄了|不做了|不剪了|停下)(?:吧|了|掉|剪辑|刚才|之前|上面|的|要求|操作|全部)*$`);
const HOLD = /(?<![按照])先[^，]{0,8}(?<![按照][^，]{0,8})(?:方案|计划|思路|想法|怎么剪|怎么改|怎么处理|打算)|先[^，]{0,3}(?:给我看|让我看|告诉我|跟我说)|(?:先|暂时)(?:别|不要|不)(?:急着?|忙着?)?(?:剪|动|删|开始|动手)(?:手|片子|视频|它)?$|等我(?:确认|同意|看过|说)/;

/** names：素材的名字。引号里是口播原文，不当成要求看（换成〇）；引号里是素材名的留着 */
export function unquote(text, names = []) {
  return String(text ?? '').replace(/[“「"『]([^”」"』]*)[”」"』]/g, (m, q) => (names.some((n) => n && (q.includes(n) || n.includes(q))) && q ? q : '〇'));
}

const BACK = /恢复|加回|放回|还原|找回|补回|留回|要回|回来|[剪删](?:得?太)?[多错过]/;
const KINDS = ['content', 'mistake', 'crew', 'filler', 'pause'];
/**
 * 一句话里的要求。content 正文、mistake 说错重说、crew 工作人员的话和闲话、filler 语气词、pause 停顿：
 * true 要剪，false 不许剪，没写就是没说。hold：先给方案，还不能动手。
 * quiet：说到的全是字幕、调色、停顿这类，没有要剪内容。lasting：哪几类是"别动、取消"，以后几轮也算数
 */
export function readRequest(text) {
  const list = String(text ?? '').split(/[，。；：！？\n,;:!?+＋]+|但是?|不过/).map((p) => p.replace(/\s+/g, '')).filter(Boolean);
  const [ask, no] = [{}, {}];
  const only = { on: false, kinds: new Set(), cut: false };
  let [all, stop, hold, last] = [false, false, false, false];
  for (const whole of list) {
    if (HOLD.test(whole) && !FORBID.test(whole)) hold = true;
    const p = hold && HOLD.test(whole) ? whole.replace(/怎么[剪改处]理?|(?:先|暂时)(?:别|不要|不)(?:急着?|忙着?)?(?:剪|动|删|开始|动手).*$/g, '') : whole; // "去废话先给方案"：要求照记
    if (!p) continue;
    const forbid = FORBID.test(p) && !PARTS.test(p) && !THIS_ONE.test(p);
    if (forbid) all = true;
    if (/^(?:再|都)?(?:别|不要|不用)再?剪了?[吧啦]?$/.test(p) || (BARE_NO.test(p) && !last) || BARE_CANCEL.test(p)) stop = true;
    last = !new RegExp(`${VERB}|${NOT}`).test(p); // "三点那句，别删"：说的是前面点到的那句
    const subtitle = /字幕|标题|卡片|错字/.test(p) && !CUT.test(p) && !/去/.test(p); // "第三句字幕说错了"是改字幕
    const said = {};
    const note = (kinds, words) => {
      if (subtitle || !new RegExp(words, 'i').test(p)) return;
      for (const k of kinds) said[k] = !(negated(p, words) || new RegExp(`${CANCEL}`).test(p));
    };
    note(['filler', 'mistake', 'content'], WASTE);
    if (said.mistake === undefined && !subtitle && EDIT.test(p) && !SPOT.test(p)) {
      const off = new RegExp(`(?:${NOT}|${CANCEL})[^，]{0,4}剪`).test(p);
      for (const k of ['filler', 'mistake', 'content']) said[k] = !off;
    }
    if (!/[这那第]个?[嗯呃]/.test(p) && !(THIS_ONE.test(p) && /嗯|呃/.test(p))) note(['filler'], FILLER); // "开头那个嗯别删"只说那一个
    note(['crew'], CREW);
    if (new RegExp(MISTAKE, 'i').test(p)) { note(['mistake'], MISTAKE); if (said.mistake) said.content = true; }
    if (!(negated(p, PAUSE) && (/[这那第]\S{0,2}[处个秒]|\d/.test(p) || /开头|结尾|中间|后面|前面/.test(p)))) note(['pause'], PAUSE); // 某一处停顿留着，不是都不收
    const kinds = KINDS.filter((k) => said[k]);
    const denied = KINDS.some((k) => said[k] === false);
    const acts = new RegExp(`${VERB}|不要|别留`).test(p);
    const plain = !kinds.length && !BACK.test(p) && !denied && !forbid && !new RegExp(`${NOT}[^，]{0,6}${VERB}|${CANCEL}`).test(p)
      && (SELECT.test(p) ? !FINISH.test(p) && !OTHER.test(p) : (CUT.test(p) || TARGET.test(p)) && !OTHER.test(p) && !/^(?:都|帮我|给我)*(?:删|剪|去|拿)掉?(?:吧|就行)?$|剪(?:好|完)了/.test(p)); // 点名删某一段、压时长
    // 只做某事：在它前面顺口提到的都不算；后面又明说要剪的才加上
    const strict = !forbid && !denied && (ONLY.test(p) || JUST.test(p)) && !/不[只仅光]/.test(p) && (kinds.length || plain || FINISH.test(p)) && !SELECT.test(p.replace(/只要(?=.*(?:字幕|调色|停顿))/, ''))
      && !(kinds.length === 1 && kinds[0] === 'pause' && THRESHOLD.test(p) && list.some((q) => q !== p && new RegExp(`${MISTAKE}|${CREW}|${WASTE}|${FILLER}`).test(q) && new RegExp(VERB).test(q)));
    if (strict && !(JUST.test(p) && !ONLY.test(p) && FINISH.test(p) && /[再加]/.test(p) && Object.values(ask).some(Boolean) && !all)) {
      only.on = true;
      for (const k of kinds) only.kinds.add(k);
      if (plain) only.cut = true;
    } else if (only.on && acts) { for (const k of kinds) only.kinds.add(k); if (plain) only.cut = true; }
    for (const k of KINDS) if (said[k] === true) ask[k] = true; else if (said[k] === false) no[k] = true;
    if (plain) ask.content = true;
  }
  const out = {};
  const lasting = new Set();
  const wasted = ask.mistake && ask.filler;
  const crewNamed = !!no.crew;
  for (const k of KINDS) if (ask[k]) out[k] = true;
  // "废话不用删"没提到的几类也别动；另外点名要剪的照剪
  if (no.content && !(ask.mistake || ask.crew)) no.crew ||= !ask.crew;
  if (only.on) {
    for (const k of KINDS) {
      if (only.kinds.has(k)) out[k] = true;
      else if (k === 'content' && (only.cut || only.kinds.has('mistake'))) out[k] = true;
      else if (k === 'crew' && only.kinds.has('mistake')) delete out[k]; // 说错重录里常夹着跟工作人员说的话
      else if (k === 'pause' && only.kinds.has('mistake') && only.kinds.has('filler')) { if (!ask.pause) delete out[k]; } // 只去废话：停顿没说不许收
      else out[k] = false;
    }
  }
  const own = (k) => only.on && only.kinds.has(k); // "只剪说错的，别动内容"：点了名的除外
  if (all) for (const k of ['content', 'mistake', 'crew', 'filler']) if (!own(k) && !(k === 'filler' && ask.filler) && !(['content', 'crew'].includes(k) && own('mistake'))) { out[k] = false; lasting.add(k); }
  for (const k of KINDS) if (no[k]) {
    if (k === 'content' && (ask.mistake || ask.crew || ask.content) && !(no.mistake && !ask.crew)) continue;
    if (k !== 'content' || !wasted) { out[k] = false; lasting.add(k); }
  }
  if (stop && !Object.values(out).some((v) => v === true)) for (const k of KINDS) { out[k] = false; if (!hold) lasting.add(k); }
  const quiet = !hold && list.some((p) => OTHER.test(p)) && !ask.content && !ask.mistake && !ask.crew;
  return { ...out, hold, quiet, lasting, crewNamed, stop, empty: !Object.keys(out).length && !hold && !quiet && !stop };
}

/** 几句话合起来看：后说的盖过先说的，没再提的还照先说的 */
export function mergeRequests(list) {
  const out = { lasting: new Set(), quiet: list.every((r) => r.quiet || r.empty) && list.some((r) => r.quiet), hold: !!list.at(-1)?.hold };
  for (const r of list) for (const k of KINDS) if (r[k] !== undefined) { out[k] = r[k]; if (r.lasting.has(k)) out.lasting.add(k); else out.lasting.delete(k); }
  out.crewNamed = list.some((r) => r.crewNamed);
  return out;
}

/**
 * 这一轮能做什么。current：这一轮的要求（见 currentAsk）；earlier：更早说过的每一句，里面"别动、取消"没被后来的要求盖掉的还算数
 */
export function permit(current, earlier = []) {
  const now = mergeRequests(current);
  const before = mergeRequests(earlier);
  const out = { hold: now.hold };
  for (const k of KINDS) {
    if (now[k] !== undefined) out[k] = now[k];
    else if (k === 'crew' && now.mistake === true && !before.crewNamed) continue; // "别动内容"之后又说"去废话"：工作人员的话也归它管
    else if (before[k] === false && before.lasting.has(k)) out[k] = false;
    else if (now.quiet && k !== 'pause') out[k] = false; // 只说了加字幕、收停顿这类，没有要剪内容
  }
  /** 要不要通读找说错重说：true 必须，false 不许，null 看不出来 */
  out.read = out.hold ? false : out.mistake === true || out.crew === true ? true : out.mistake === false ? false : null;
  /** 通读时只找哪些：crew 只找工作人员的话和闲话，nocrew 除了它们都找 */
  out.scope = out.crew === true && out.mistake !== true ? 'crew' : out.crew === false ? 'nocrew' : 'all';
  return out;
}
export const wantsReading = (text) => permit([readRequest(text)]).read;

const GO = /^(?:好(?!像)|可以|行(?!不行)|嗯|对(?!不|了)|是的|确认|没问题|继续|开始|动手|来吧|剪吧|就这样|就这么|按你说的|按这个|按方案|照你说的|同意|ok)/i;
/** "可以，开始吧"：没有新要求，照上一句说的做 */
export const goAhead = (text) => String(text ?? '').length <= 14 && GO.test(String(text).trim());
/**
 * 这一轮的要求由哪几句话组成，返回从第几句开始。刚让看过方案、现在说"可以"的，
 * 从要方案那句一直算到现在（中间补充的都算）；只回一句"继续"的，看上一句
 */
export function currentAsk(texts) {
  const last = texts.length - 1;
  if (last < 1 || !GO.test(texts[last].trim())) return Math.max(0, last);
  for (let i = last - 1; i >= 0 && !(GO.test(texts[i].trim()) && !readRequest(unquote(texts[i])).hold); i--) if (readRequest(unquote(texts[i])).hold) return i;
  let i = last;
  while (i > 0 && goAhead(texts[i]) && readRequest(unquote(texts[i])).empty) i--;
  return i;
}
/** 用户要把剪掉的话加回来 */
export const wantsBack = (text) => /恢复|加回|放回|还原|找回|补回|留回|要回|回来|误删|删错|多删|剪错|不该[删剪]|(?:别|不要)[删剪]/.test(String(text ?? ''));
/** 用户要再查一遍，或对留哪一遍有具体说法：以前通读的结果不能直接拿来用 */
export const asksAgain = (text) => /再.{0,4}(?:检查|查|看|读|听|找)|重新|还有|还是有|没(?:剪|删|去|清)|漏|[前后头]一?[遍个次版]|第[一二三12３3][遍个次版]|留[^，。]{0,4}[遍版]/.test(String(text ?? ''));
