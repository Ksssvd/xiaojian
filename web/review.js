// 文字稿页：看 AI 删了什么、恢复、手动删、改错字、试看，再按改好的稿子重新出片（不调用模型）。
// 切点全部由 edl.js 换算，和真正出片用的是同一套。
import { compileEdl, cutPause, cutWordRange, edlDuration, fileDuration, gapRange, sameCut, spansIn, withPace, PACES } from './edl.js';
import { SUBTITLE_STYLES } from './subtitleStyles.js';
import { gapBetween } from './words.js';

const { justStarted, state: app, api, toast, escapeHtml } = window.xj;
const root = document.querySelector('#review-view');

let id = null;        // 当前素材
let data = null;      // 服务端给的文字稿、标注
let doc = null;       // 正在编辑的剪辑稿
let rev = 0;
let wantSubtitle = false;
let wantStyle = 'classic';
let dropCards = new Set(); // 这次出片要拿掉的动画卡片
let undoStack = [];
let redoStack = [];
let sel = null;       // 选中的词 [a, b]
let segs = [];
let saving = null;    // 正在进行的保存
let timer = null;
let dirty = false;
let loadSeq = 0;
let visible = false;
let finishWord = null; // 正在改字时：收掉输入框、把打的字记进稿子
let opening = false;  // 正在存旧稿、取新稿（换素材、刷新）：这时改的会被新稿盖掉，先不收
let inFlight = null;  // 发出去了、还没等到回音的那一份
let dropStash = false;
let failed = false;   // 手上的修改没存进去
let blocked = false;  // 上次的备份没交上，又接不到现在这份稿子上：交上之前不收新的修改，免得把备份盖掉
const staleTold = new Set();
let keptItems = new Set(); // 用户点过"保留"的待定项

root.innerHTML = `
  <div class="rv-empty" id="rv-empty"></div>
  <div class="rv-main" id="rv-main" hidden>
    <div class="rv-side">
      <select id="rv-source" aria-label="素材"></select>
      <video id="rv-video" playsinline controls preload="metadata"></video>
      <p class="hint" id="rv-video-note" hidden>这条素材在这里放不出来，不影响剪辑和出片。</p>
      <div class="rv-row"><button class="btn" id="rv-trial">试看剪完的效果</button></div>
      <div class="rv-stats" id="rv-stats"></div>
      <div class="rv-field"><span>句间停顿</span><div class="seg" id="rv-pace">${Object.entries(PACES).map(([k, p]) => `<button data-pace="${k}">${p.name}</button>`).join('')}</div></div>
      <label class="rv-check"><input type="checkbox" id="rv-sub" /> 成片带字幕</label>
      <div class="rv-styles" id="rv-styles" role="radiogroup" aria-label="字幕样式">${Object.entries(SUBTITLE_STYLES).map(([k, s]) => `<button class="rv-style s-${k}" role="radio" data-style="${k}" title="${s.desc}"><b>重点<i>来了</i></b><span>${s.name}</span></button>`).join('')}</div>
      <div class="rv-field" id="rv-cards-box" hidden><span>动画卡片</span><div class="rv-cards" id="rv-cards"></div></div>
      <div class="rv-foot"><button class="btn black" id="rv-render">重新出片</button><p class="hint" id="rv-hint"></p></div>
    </div>
    <div class="rv-doc">
      <div class="rv-tools">
        <button class="btn" id="rv-undo" title="撤销（⌘Z）">撤销</button>
        <button class="btn" id="rv-redo" title="重做（⇧⌘Z）">重做</button>
        <button class="btn" id="rv-accept"></button>
        <span class="rv-legend"><s>已删</s><mark>待你定</mark></span>
      </div>
      <div class="rv-stash" id="rv-unsaved" hidden><span></span><button class="btn">重试</button></div>
      <div class="rv-stash" id="rv-stash" hidden><span>你有一份还没出片的修改被换下来了。</span><button class="btn" data-act="back">找回我的修改</button><button class="btn" data-act="drop">不要了</button></div>
      <div class="rv-weak" id="rv-weak" hidden></div>
      <div class="rv-pending" id="rv-pending" hidden></div>
      <div class="rv-text" id="rv-text" tabindex="0" aria-label="文字稿"></div>
    </div>
  </div>
  <div class="rv-pop" id="rv-pop" hidden></div>`;
const $ = (s) => root.querySelector(s);
const video = $('#rv-video');
const textBox = $('#rv-text');
const pop = $('#rv-pop');

const sources = () => [...app.videos.values()].filter((v) => v.kind === 'source' && v.wordCount);
const clone = (x) => JSON.parse(JSON.stringify(x));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const wordText = (i) => doc.fixes[i] ?? data.words[i].w;

// ---------- 没确认存好的修改 ----------
// 每改一下就先记在浏览器里，服务端确认收下才划掉。没收下的（断网、关页面、和别处撞上），下次打开时交给服务端：
// 能接着存就直接存，不能就放进"可找回"。所以任何时候都只有一处可找：页面顶上的「找回我的修改」
// Mac 应用每次打开的地址都不同，浏览器里记的下次读不到，所以同时在应用的数据文件夹里记一份
const mac = window.xiaojian;
const unsavedKey = (sid) => `xj-unsaved-${sid}`;
const notes = new Map(); // 这一页手上的备份；浏览器存储写不进去时也不至于当成没有
const readUnsaved = (sid) => { try { return notes.get(sid) ?? localStorage.getItem(unsavedKey(sid)); } catch { return null; } };
const parsed = (text) => { try { const b = JSON.parse(text); return b?.doc && typeof b.doc === 'object' ? b : null; } catch { return null; } };
const jot = (sid, text) => { notes.set(sid, text); try { localStorage.setItem(unsavedKey(sid), text); } catch { /* 存不了时还有自动保存 */ } };
const unjot = (sid) => { notes.delete(sid); try { localStorage.removeItem(unsavedKey(sid)); } catch { /* 用不了本机存储时也没有东西可删 */ } };
/** 只有确认进了文字稿或"可找回"才能调用 */
const forget = (sid) => { mac?.keepUnsaved(sid, null); unjot(sid); };
const mineNow = () => ({ rev, doc, words_hash: data.words_hash, ...(inFlight ? { prev: inFlight } : {}) });
function remember() {
  const text = JSON.stringify({ ...mineNow(), at: Date.now() });
  jot(id, text);
  mac?.keepUnsaved(id, text);
}
/** 读不出来、或对不上现在文字稿的备份：接不回去，但原样挪到旁边留着，不删 */
async function setAside(sid, text) {
  try {
    if (mac) { if (!(await mac.setAsideUnsaved(sid, text))) return false; } else localStorage.setItem(`xj-aside-${sid}-${Date.now()}`, text);
  } catch { return false; }
  if (readUnsaved(sid) === text) unjot(sid);
  toast('有一份上次没存好的修改接不回来了（文件坏了，或素材重新转写过）。原样留了一份，没有删');
  return true;
}
// 两边都有时用较新的：刷新页面时，浏览器里的可能比文件里的新
for (const [sid, text] of Object.entries(mac?.unsavedAll() || {})) {
  if (!(parsed(readUnsaved(sid))?.at > (parsed(text)?.at || 0))) jot(sid, text);
  else if (!parsed(text)) mac.setAsideUnsaved(sid, text);
}
/** 把这条素材没确认存好的修改交给服务端。都有着落了返回 true；没交上的备份原样留着 */
async function handOver(sid) {
  const live = sid === id && dirty && !!data;
  const text = live ? JSON.stringify(mineNow()) : readUnsaved(sid);
  if (text === null) return true;
  if (!parsed(text)) return setAside(sid, text);
  try {
    await api('PUT', `/api/edits/${sid}`, { ...JSON.parse(text), keep: true }, { keepalive: true });
  } catch (err) {
    if (![400, 403, 404].includes(err.status) && err.code !== 'words_changed') return false;
    if (!(await setAside(sid, readUnsaved(sid) ?? text))) return false; // 这几种再交多少次也收不下
    if (live) dirty = false;
    return true;
  }
  if (live) {
    if (text !== JSON.stringify(mineNow())) return !dirty; // 交的途中又改了，或已经另外存好
    dirty = false;
  } else if (readUnsaved(sid) !== text) return readUnsaved(sid) === null; // 交的途中换成了更新的一份
  forget(sid);
  return true;
}
/** 没打开文字稿页时也要交，不然 AI 看到的是旧稿。again：用户正等着结果，没交上每次都说；否则只说一次 */
let toldLeft = false;
async function handOverAll(again = false) {
  let ok = true;
  for (const v of sources()) if ((v.id !== id || !data) && !(await handOver(v.id))) ok = false;
  if (!ok && (again || !toldLeft)) { toldLeft = true; toast('上次在「文字稿」里的修改还没存进去，已经留着。到「文字稿」页可以重试'); }
  return ok;
}

// ---------- 读取与保存 ----------
async function load(nextId, { keepPlace = false } = {}) {
  finishWord?.(); // 正在改的字先收进稿子里
  const seq = ++loadSeq;
  opening = true;
  const place = keepPlace ? textBox.scrollTop : 0;
  const mine = nextId === id && data && dirty ? clone(doc) : null;
  try {
    if (saving) await saving;
    const safe = await handOver(nextId);
    const d = await api('GET', `/api/edits/${nextId}`);
    if (seq !== loadSeq) return;
    opening = false;
    const changedSource = id !== nextId;
    const sameFinal = !changedSource && data && data.base_id === d.base_id; // 成品没换（比如断线重连）：字幕、样式、卡片的选择留着
    if (changedSource) { undoStack = []; redoStack = []; keptItems = new Set(readKept(nextId, d)); }
    const keepMine = !safe && mine && d.rev === rev; // 没交上，但服务端也没变过：接着留在手上
    // 没交上的备份：是接着现在这份稿子改的，就直接拿来用，接着改也都在；不是就先锁住
    const note = !safe && !keepMine ? readUnsaved(nextId) : null;
    const left = parsed(note);
    const goOn = left && left.words_hash === d.words_hash && (left.rev === d.rev || (left.prev && same(left.prev, d.doc)));
    blocked = note !== null && !goOn;
    id = nextId;
    data = d;
    if (!keepMine) {
      doc = clone(goOn ? left.doc : d.doc);
      rev = d.rev;
      dirty = failed = !!goOn;
      inFlight = null;
      dropStash = false;
      if (mine && !same(mine, doc)) undoStack.push(mine);
    }
    if (!sameFinal) {
      wantSubtitle = d.subtitle;
      wantStyle = d.subtitle_style;
      dropCards = new Set();
    }
    renderCards();
    sel = null;
    $('#rv-empty').hidden = true;
    $('#rv-main').hidden = false;
    $('#rv-sub').checked = wantSubtitle;
    $('#rv-source').value = id;
    if (changedSource || !video.getAttribute('src')) { $('#rv-video-note').hidden = true; video.hidden = false; video.src = d.url; }
    buildText();
    refresh();
    textBox.scrollTop = place;
    if (d.stale && !staleTold.has(id)) { staleTold.add(id); toast('这个素材重新转写过，之前的手动修改对不上了，已从头开始'); }
  } catch (err) {
    if (seq !== loadSeq) return;
    opening = false;
    if (data) { // 没打开：留在原来那份，手上的修改也都在
      $('#rv-source').value = id;
      updateButtons();
      return toast(err.message);
    }
    showEmpty(err.message);
  }
}

/** 这条素材没存上的修改，备份是不是真的写好了 */
async function noted(sid) {
  const text = readUnsaved(sid);
  if (mac) return text !== null && !!(await mac.keepUnsaved(sid, text));
  try { return text !== null && localStorage.getItem(unsavedKey(sid)) === text; } catch { return false; }
}
/** 换到另一条素材：手上改的先存好；存不进去、但备份写好了也能换，换回来接着改；两样都不行就不换。从这一刻起到新稿打开，都不收新的修改 */
async function switchTo(next) {
  finishWord?.();
  opening = true;
  updateButtons();
  if (blocked || await save() || (failed && await noted(id))) return load(next); // 锁住的那份备份原样留着，换回来还能重试
  opening = false;
  updateButtons();
  $('#rv-source').value = id;
}
/** 现在能不能改稿子；不能就说明原因 */
function locked() {
  if (app.busy) toast('小剪正在干活，等它做完再改');
  else if (opening) toast('正在打开文字稿，马上就好');
  else if (blocked) toast('上次的修改还没接回来，先点上面的「重试」');
  return app.busy || opening || blocked;
}

function showEmpty(msg, pick = false) {
  $('#rv-main').hidden = true;
  $('#rv-empty').hidden = false;
  $('#rv-empty').innerHTML = `<svg><use href="#i-text"/></svg><p>${escapeHtml(msg)}</p>${pick ? '<button class="btn black" data-pick>选择视频</button>' : ''}`;
  hidePop();
}

/** 服务端稿子变了（AI 重剪、退回上一版、别处改过）：换成最新的。手上没存上的放进"可找回"，撤销也能回来 */
async function reload() {
  if (id) await load(id, { keepPlace: true });
}

function scheduleSave() {
  dirty = true;
  remember();
  clearTimeout(timer);
  timer = setTimeout(save, 400);
}
/** 保存草稿，等到手上的修改全部存好才返回 true。存的途中又改的接着存 */
async function save() {
  finishWord?.();
  clearTimeout(timer);
  if (data && blocked) {
    await reload();
    if (blocked) toast('上次的修改还是没接回来，已经留着，稍后再试');
    return !blocked && !dirty;
  }
  let ok = data ? true : await handOverAll(true);
  while (saving || (ok && dirty && data)) ok = await (saving || send());
  return ok;
}
function send() {
  const target = id;
  const drop = dropStash;
  inFlight = clone(doc);
  dropStash = false;
  dirty = false;
  let ok = true;
  saving = api('PUT', `/api/edits/${target}`, { rev, doc: inFlight, ...(drop ? { drop_stash: true } : {}) }, { keepalive: true })
    .then((r) => {
      inFlight = null;
      failed = false;
      handOverAll(); // 能存进去了：别的素材留着的备份也补交
      rev = r.rev;
      if (dirty) remember(); else forget(target);
      if (!dropStash) data.stash = r.stash;
      updateButtons();
    })
    .catch(async (err) => {
      ok = false;
      dirty = true;
      failed = err.code !== 'busy'; // 正在干活的，干完会自己存
      dropStash = dropStash || drop;
      toast(err.message);
      updateButtons();
      if (err.code !== 'stale_edit') return; // 备份在改的那一下已经记好。可能其实送到了：inFlight 先留着，交的时候对得上
      inFlight = null;
      saving = null;
      await reload();
    })
    .then(() => { saving = null; return ok; });
  return saving;
}

const keptKey = (sid, d) => `xj-kept-${sid}-${d.words.length}-${d.duration}`;
function readKept(sid, d) {
  try { return JSON.parse(localStorage.getItem(keptKey(sid, d)) || '[]'); } catch { return []; }
}
function rememberKept() {
  try { localStorage.setItem(keptKey(id, data), JSON.stringify([...keptItems])); } catch { /* 存不了只影响下次打开时还会再问一遍 */ }
}

// ---------- 修改 ----------
/** force：已经打好的字，正忙时也先收下，等能存了再存 */
function change(fn, force = false) {
  if (!force && locked()) return;
  const before = clone(doc);
  fn(doc);
  if (same(before, doc)) return;
  undoStack.push(before);
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
  scheduleSave();
  refresh();
}
function travel(from, to) {
  if (!from.length || locked()) return;
  to.push(clone(doc));
  doc = from.pop();
  scheduleSave();
  refresh();
}
const setHas = (list, values, on) => {
  const s = new Set(list);
  for (const v of values) if (on) s.add(v); else s.delete(v);
  return [...s].sort((a, b) => a - b);
};
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
const cutRange = (a, b, on) => change((d) => Object.assign(d, cutWordRange(d, data.words, data.duration, a, b, on)));
const cutGap = (i, on) => change((d) => Object.assign(d, cutPause(d, data.words, data.duration, i, on)));
/** 停顿压掉了，但里面点名留了多少秒画面 */
const spanSec = (i) => edlDuration(spansIn(doc, gapOf(i)));
// ---------- 文字稿渲染 ----------
let wordEls = [];
let gapEls = new Map();
function buildText() {
  textBox.innerHTML = '';
  wordEls = [];
  gapEls = new Map();
  const { words, duration } = data;
  const frag = document.createDocumentFragment();
  let para = null;
  let count = 0;
  const newPara = (t) => {
    para = document.createElement('p');
    const time = document.createElement('span');
    time.className = 'rv-time';
    time.textContent = clock(t);
    para.appendChild(time);
    frag.appendChild(para);
    count = 0;
  };
  const addGap = (i) => {
    const g = gapRange(words, i, duration);
    if (g.end - g.start < 0.35) return;
    const b = document.createElement('button');
    b.className = 'gap';
    b.dataset.g = i;
    b.textContent = `${(g.end - g.start).toFixed(1)}秒`;
    para.appendChild(b);
    gapEls.set(i, b);
  };
  newPara(0);
  addGap(-1);
  words.forEach((w, i) => {
    const el = document.createElement('span');
    el.className = 'w';
    el.dataset.i = i;
    para.appendChild(el);
    wordEls.push(el);
    count += [...w.w].length;
    addGap(i);
    const next = words[i + 1];
    if (!next) return;
    const gap = next.s - w.e;
    const ends = /[。！？!?]$/.test(w.w);
    if (count > 160 || (count > 40 && (gap > 1 || ends)) || (count > 90 && gap > 0.3)) newPara(next.s);
  });
  textBox.appendChild(frag);
}

const gapGone = (i, cut) => (cut.has(i) || cut.has(i + 1)) && !doc.keepGaps.includes(i) && !spanSec(i);

/** 待用户决定的项目：已经按建议删掉的、点过保留的都不再问。口头禅单独成组，不混进来 */
function pendingItems() {
  const cut = new Set(doc.cutWords);
  const gaps = new Set(doc.cutGaps);
  const order = { content: 0, loud: 1, retake: 2, filler: 3, blip: 4, pause: 5 };
  return data.items
    .filter((it) => {
      if (it.sure || !(it.kind in order) || keptItems.has(it.id)) return false;
      if (it.kind === 'content') return range(...it.words).some((i) => cut.has(i));
      if (it.words) return !range(...it.words).every((i) => cut.has(i));
      if (it.kind === 'pause' && spanSec(it.gap)) return false; // 特意留的画面，不用再问
      if (gapGone(it.gap, cut)) return false;
      // 带短促一声的停顿：已经压掉的也请用户听一下，可能是漏识别的"不""对"
      return it.kind === 'blip' || !gaps.has(it.gap);
    })
    .sort((a, b) => order[a.kind] - order[b.kind] || (a.words?.[0] ?? a.gap) - (b.words?.[0] ?? b.gap));
}
const sureItems = () => {
  const cut = new Set(doc.cutWords);
  const gaps = new Set(doc.cutGaps);
  return data.items.filter((it) => it.sure && (it.words ? !cut.has(it.words[0]) : !gaps.has(it.gap) && !doc.keepGaps.includes(it.gap) && !spanSec(it.gap) && !gapGone(it.gap, cut)));
};

function refresh() {
  if (!data) return;
  const cut = new Set(doc.cutWords);
  const gaps = new Set(doc.cutGaps);
  const pending = pendingItems();
  const marks = new Set();
  for (const it of pending) if (it.words) range(...it.words).forEach((i) => marks.add(i));
  const pendingGaps = new Set(pending.filter((it) => it.gap !== undefined).map((it) => it.gap));
  wordEls.forEach((el, i) => {
    const t = wordText(i);
    const prev = i ? wordText(i - 1) : '';
    const text = gapBetween(prev, t) + (t || '（不显示）');
    if (el.textContent !== text) el.textContent = text;
    el.className = `w${cut.has(i) ? ' cut' : ''}${marks.has(i) ? ' ask' : ''}${doc.fixes[i] !== undefined ? ' fixed' : ''}${sel && i >= sel[0] && i <= sel[1] ? ' sel' : ''}`;
  });
  for (const [i, el] of gapEls) {
    // 挨着的话被删掉时，这处停顿也跟着没了
    const gone = gapGone(i, cut);
    const part = !doc.keepGaps.includes(i) && (gaps.has(i) || cut.has(i) || cut.has(i + 1)) ? spanSec(i) : 0;
    const len = (gapOf(i).end - gapOf(i).start).toFixed(1);
    el.textContent = part ? `留${part.toFixed(1)}/${len}秒` : `${len}秒`;
    el.className = `gap${(gaps.has(i) && !part) || gone ? ' cut' : ''}${gone ? ' gone' : ''}${pendingGaps.has(i) && !gone ? ' ask' : ''}`;
    el.title = part ? '这处停顿只留了点名要的画面，点一下整段压缩' : gone ? '旁边的话删掉了，这处停顿也一起收掉；点一下单独留下它' : gaps.has(i) ? '这处停顿已压缩，点一下恢复' : '点一下压缩这处停顿';
  }
  segs = compileEdl(data.words, doc, data.duration);
  $('#rv-stats').innerHTML = `原片 <b>${fmt(data.duration)}</b> → 成片 <b>${fmt(fileDuration(segs, data.fps))}</b>`;
  root.querySelectorAll('#rv-pace button').forEach((b) => b.classList.toggle('on', b.dataset.pace === doc.pace));
  const sure = sureItems();
  $('#rv-accept').hidden = !sure.length;
  $('#rv-accept').textContent = `删掉有把握的 ${sure.length} 处`;
  $('#rv-accept').title = '独立的"嗯、呃"和确认没有声音的长停顿';
  renderWeak(cut);
  renderPending(pending);
  updateButtons();
}
const fmt = (s) => (s < 60 ? `${s.toFixed(1)}秒` : `${Math.floor(s / 60)}分${Math.round(s % 60)}秒`);

/** 口头禅按词分组：一次全删 / 全留 */
function renderWeak(cut) {
  const groups = new Map();
  for (const it of data.items) {
    if (it.kind !== 'weak') continue;
    const own = range(...it.words);
    const t = own.map((i) => data.words[i].w).join('').replace(/[，。！？；：、,.!?;:\s]/g, '');
    groups.set(t, [...(groups.get(t) || []), own]);
  }
  const box = $('#rv-weak');
  box.hidden = !groups.size;
  if (!groups.size) return;
  box.innerHTML = '<span>可能是口头禅，点一下整组删掉或恢复：</span>';
  for (const [t, list] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    const left = list.filter((own) => own.some((i) => !cut.has(i))).length;
    const b = document.createElement('button');
    b.className = `weak${left ? '' : ' cut'}`;
    b.textContent = left && left < list.length ? `${t} 还剩 ${left}/${list.length}` : `${t} ${list.length}`;
    b.addEventListener('click', () => change((d) => { d.cutWords = setHas(d.cutWords, list.flat(), left > 0); }));
    box.appendChild(b);
  }
}

let pendingId = null;
function renderPending(list) {
  const box = $('#rv-pending');
  box.hidden = !list.length;
  if (!list.length) return;
  let k = list.findIndex((it) => it.id === pendingId);
  if (k < 0) k = 0;
  const it = list[k];
  pendingId = it.id;
  const text = it.words ? range(...it.words).map((i) => gapBetween(i > it.words[0] ? wordText(i - 1) : '', wordText(i)) + wordText(i)).join('') : `${(gapOf(it.gap).end - gapOf(it.gap).start).toFixed(1)} 秒停顿`;
  const restoring = it.kind === 'content' || (it.kind === 'blip' && doc.cutGaps.includes(it.gap));
  box.innerHTML = `
    <div class="rv-p-head"><b>待你定 ${k + 1}/${list.length}</b><span>${escapeHtml(restoring && it.kind === 'blip' ? '压掉的停顿里有短促一声，听一下有没有误删' : it.reason)}</span>
      <button class="link" data-act="prev" aria-label="上一处">‹</button><button class="link" data-act="next" aria-label="下一处">›</button></div>
    <div class="rv-p-text">「${escapeHtml(text.length > 90 ? `${text.slice(0, 90)}…` : text)}」</div>
    <div class="rv-p-act">
      <button class="btn" data-act="listen">听一下</button>
      <button class="btn" data-act="keep">${restoring ? '恢复' : '保留'}</button>
      <button class="btn" data-act="cut">${restoring ? '确认删掉' : '删掉'}</button>
    </div>`;
  box.onclick = (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'prev' || act === 'next') {
      pendingId = list[(k + (act === 'next' ? 1 : list.length - 1)) % list.length].id;
      refresh();
      return reveal(list.find((x) => x.id === pendingId));
    }
    if (act === 'listen') { reveal(it); return listen(it); }
    if (locked()) return;
    pendingId = list[k + 1]?.id || null;
    const settle = () => { keptItems.add(it.id); rememberKept(); refresh(); };
    if (act === 'keep') {
      if (restoring && it.words) cutRange(it.words[0], it.words[1], false);
      else if (restoring) { keptItems.add(it.id); rememberKept(); cutGap(it.gap, false); }
      else settle();
    } else if (restoring) settle();
    else if (it.words) cutRange(it.words[0], it.words[1], true);
    else { keptItems.add(it.id); rememberKept(); cutGap(it.gap, true); }
    const next = pendingItems().find((x) => x.id === pendingId);
    if (next) reveal(next);
  };
}
const gapOf = (i) => gapRange(data.words, i, data.duration);
function reveal(it) {
  const el = it.words ? wordEls[it.words[0]] : gapEls.get(it.gap) || wordEls[Math.max(0, it.gap)];
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el?.classList.add('flash');
  setTimeout(() => el?.classList.remove('flash'), 1200);
}

let stopping = false;
let launching = false; // 点了出片、还没真正开始
function updateButtons() {
  if (!data) return;
  const base = data.base_doc;
  const single = onlyThisSource();
  const changed = !base || !single || !sameCut(base, doc) || !same(base.fixes, doc.fixes) || wantSubtitle !== data.subtitle || (wantSubtitle && wantStyle !== data.subtitle_style) || dropCards.size > 0;
  $('#rv-stash').hidden = !data.stash;
  $('#rv-unsaved').hidden = !blocked && !(failed && dirty);
  $('#rv-unsaved span').textContent = blocked ? '上次的修改没接回来，已经替你留着。接回来之前，这份文字稿先不能改。' : '你的修改还没存进文字稿，可能是磁盘满了。腾出空间后点「重试」。';
  $('#rv-styles').hidden = !wantSubtitle;
  for (const b of $('#rv-styles').children) { b.classList.toggle('on', b.dataset.style === wantStyle); b.setAttribute('aria-checked', String(b.dataset.style === wantStyle)); }
  // 干活时这个按钮就是停止键（这一页看不到对话框那个）；访客不能停主人的
  const canStop = app.busy && !(app.guest && app.busyBy !== 'guest');
  $('#rv-render').disabled = app.busy ? !canStop || stopping : launching || opening || !changed || !segs.length;
  $('#rv-render').classList.toggle('stop', canStop);
  if (!app.busy) stopping = false;
  $('#rv-render').textContent = app.busy ? (stopping ? '停止中…' : canStop ? '停止' : '小剪正在干活…') : base ? '重新出片' : '按这份稿子出片';
  $('#rv-undo').disabled = !undoStack.length || app.busy;
  $('#rv-redo').disabled = !redoStack.length || app.busy;
  $('#rv-hint').textContent = !segs.length ? '内容全被删光了，至少留一句'
    : !changed ? '和当前成品一致'
      : !single && !currentVersion() ? '已经按这份稿子剪好，但还没有定稿。点上面的按钮就出成片。'
      : !single ? '当前成品不是按这份稿子剪的（比如多素材拼接、动画，或更早的版本）。在这里出片只用这一条素材。'
        : `按上面的稿子重新剪${[data.color && '调色', data.cards.some((c) => !c.off && !dropCards.has(c.id)) && '动画卡片'].filter(Boolean).map((x, i) => (i ? `和${x}` : `，保留${x}`)).join('')}。在本机完成，不花模型的钱。`;
}
const currentVersion = () => app.versions?.list?.[app.versions.index];
/** 当前成品是不是就从这条素材剪出来的。剪好了但中途停下、还没定稿的不算 */
function onlyThisSource() {
  const cur = currentVersion();
  return cur ? cur.videoId === data.base_id : !data.base_id;
}

// ---------- 播放 ----------
let mode = 'raw'; // raw 原样放；trial 跳过删掉的；clip 只放一小段
let clipEnd = 0;
function playFrom(t) {
  video.currentTime = Math.max(0, t);
  video.play().catch(() => {});
}
function listen(it) {
  const from = it.words ? data.words[it.words[0]].s : gapOf(it.gap).start;
  const to = it.words ? data.words[(it.keep || it.words)[1]].e : gapOf(it.gap).end;
  mode = 'clip';
  clipEnd = to + 0.4;
  playFrom(from - 0.4);
}
$('#rv-trial').addEventListener('click', () => {
  if (mode === 'trial' && !video.paused) return video.pause();
  mode = 'trial';
  const at = segs.find((s) => video.currentTime < s.end - 0.05);
  if (!at) return playFrom(segs[0]?.start || 0);
  playFrom(Math.max(video.currentTime, at.start));
});
video.addEventListener('error', () => { if (video.getAttribute('src')) { video.hidden = true; $('#rv-video-note').hidden = false; } });
video.addEventListener('pause', () => { if (mode === 'clip') mode = 'raw'; $('#rv-trial').textContent = '试看剪完的效果'; });
let nowEl = null;
function tick() {
  if (!video.paused && data && visible) {
    const t = video.currentTime;
    if (mode === 'clip' && t >= clipEnd) video.pause();
    if (mode === 'trial') {
      $('#rv-trial').textContent = '暂停试看';
      const s = segs.find((x) => t < x.end - 0.02);
      if (!s) { video.pause(); mode = 'raw'; }
      else if (t < s.start - 0.05 && !video.seeking) video.currentTime = s.start;
    }
    const i = wordAt(t);
    if (wordEls[i] !== nowEl) {
      nowEl?.classList.remove('now');
      nowEl = wordEls[i];
      nowEl?.classList.add('now');
      if (nowEl && mode === 'trial') keepInView(nowEl);
    }
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
function wordAt(t) {
  let lo = 0;
  let hi = data.words.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (data.words[mid].s <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
}
function keepInView(el) {
  const b = textBox.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.top < b.top + 20 || r.bottom > b.bottom - 40) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// ---------- 选词、拖选、改字 ----------
let anchor = null;
const wordFrom = (e) => {
  const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.w');
  return el && textBox.contains(el) ? Number(el.dataset.i) : null;
};
function select(a, b) {
  sel = [Math.min(a, b), Math.max(a, b)];
  wordEls.forEach((el, i) => el.classList.toggle('sel', i >= sel[0] && i <= sel[1]));
}
textBox.addEventListener('pointerdown', (e) => {
  if (e.target.closest('input')) return;
  const i = wordFrom(e);
  hidePop();
  if (i === null) { sel = null; return refresh(); }
  if (e.shiftKey && sel) { select(sel[0], i); anchor = sel[0]; return; }
  anchor = i;
  select(i, i);
});
textBox.addEventListener('pointermove', (e) => {
  if (anchor === null || e.pointerType === 'touch' || !(e.buttons & 1)) return;
  const i = wordFrom(e);
  if (i !== null) select(anchor, i);
});
window.addEventListener('pointerup', () => {
  if (anchor === null) return;
  anchor = null;
  if (!sel || !data) return;
  // 单点一个已删的词：选中整段被删的内容，方便一次恢复
  const at = sel[0];
  if (sel[0] === sel[1] && doc.cutWords.includes(sel[0])) {
    const cut = new Set(doc.cutWords);
    let [a, b] = sel;
    while (cut.has(a - 1)) a--;
    while (cut.has(b + 1)) b++;
    select(a, b);
  }
  if (video.paused || mode !== 'trial') { mode = 'raw'; video.currentTime = data.words[sel[0]].s; }
  showPop(at); // 选中整段时开头可能在屏幕外，菜单跟着点的那个词
});
textBox.addEventListener('pointercancel', () => { anchor = null; });
textBox.addEventListener('dblclick', (e) => {
  if (e.target.closest('input')) return;
  const i = wordFrom(e);
  if (i !== null) editWord(i);
});
textBox.addEventListener('click', (e) => {
  const g = e.target.closest('.gap');
  if (g) cutGap(Number(g.dataset.g), !g.classList.contains('cut'));
});

function showPop(at = sel[0]) {
  const [a, b] = sel;
  const allCut = range(a, b).every((i) => doc.cutWords.includes(i));
  pop.innerHTML = `
    <button data-do="${allCut ? 'restore' : 'cut'}">${allCut ? '恢复' : '删掉'}</button>
    <button data-do="play">听这里</button>
    <button data-do="sentence">选整句</button>
    ${a === b ? '<button data-do="fix">改字</button>' : ''}`;
  pop.hidden = false;
  const box = root.getBoundingClientRect();
  const r = wordEls[at].getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(r.left - box.left, box.width - pop.offsetWidth - 8))}px`;
  const top = r.top - box.top - pop.offsetHeight - 6;
  pop.style.top = `${(top > 4 ? top : r.bottom - box.top + 6) + root.scrollTop}px`; // 手机上整页会滚动
}
function hidePop() { pop.hidden = true; }
textBox.addEventListener('scroll', hidePop);
pop.addEventListener('click', (e) => {
  const act = e.target.dataset.do;
  if (!act || !sel) return;
  const [a, b] = sel;
  if (act === 'cut' || act === 'restore') { hidePop(); cutRange(a, b, act === 'cut'); }
  if (act === 'play') { mode = 'clip'; clipEnd = a === b ? data.duration : data.words[b].e + 0.1; playFrom(data.words[a].s - 0.05); }
  if (act === 'fix') { hidePop(); editWord(a); }
  if (act === 'sentence') {
    const stop = (i) => i < 0 || i >= data.words.length - 1 || /[。！？!?；;，,]$/.test(data.words[i].w) || data.words[i + 1].s - data.words[i].e > 0.5;
    let [x, y] = sel;
    while (!stop(x - 1)) x--;
    while (!stop(y)) y++;
    select(x, y);
    showPop();
  }
});

/** 改错字：只影响字幕，不影响声音和切点 */
function editWord(i) {
  if (locked()) return;
  hidePop();
  const el = wordEls[i];
  const input = document.createElement('input');
  input.value = wordText(i);
  input.maxLength = 60;
  input.className = 'rv-input';
  input.style.width = `${Math.max(3, [...input.value].length + 2)}em`;
  el.textContent = '';
  el.appendChild(input);
  input.focus();
  input.select();
  let closed = false;
  const close = (ok) => {
    if (closed) return;
    closed = true;
    finishWord = null;
    const v = input.value.trim();
    el.textContent = '';
    if (ok) change((d) => { if (v === data.words[i].w) delete d.fixes[i]; else d.fixes[i] = v; }, true);
    refresh();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.isComposing) close(true);
    if (e.key === 'Escape') close(false);
  });
  input.addEventListener('blur', () => close(true));
  finishWord = () => close(true);
}

document.addEventListener('keydown', (e) => {
  if (!visible || !data || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) travel(redoStack, undoStack); else travel(undoStack, redoStack);
  } else if ((e.key === 'Backspace' || e.key === 'Delete') && sel) {
    e.preventDefault();
    const [a, b] = sel;
    hidePop();
    cutRange(a, b, !range(a, b).every((i) => doc.cutWords.includes(i)));
  } else if (e.key === 'Escape') {
    sel = null;
    hidePop();
    refresh();
  }
});

// ---------- 侧栏操作 ----------
$('#rv-undo').addEventListener('click', () => travel(undoStack, redoStack));
$('#rv-redo').addEventListener('click', () => travel(redoStack, undoStack));
$('#rv-accept').addEventListener('click', () => change((d) => {
  const sure = sureItems();
  d.cutWords = setHas(d.cutWords, sure.filter((x) => x.words).map((x) => x.words[0]), true);
  d.cutGaps = setHas(d.cutGaps, sure.filter((x) => x.gap !== undefined).map((x) => x.gap), true);
}));
$('#rv-pace').addEventListener('click', (e) => {
  const p = e.target.dataset.pace;
  if (p) change((d) => Object.assign(d, withPace(d, data.words, data.duration, p)));
});
/** 当前成品里的动画卡片：点名字跳到那句话，取消勾选就在下次出片时拿掉 */
function renderCards() {
  $('#rv-cards-box').hidden = !data.cards.length;
  $('#rv-cards').innerHTML = data.cards.map((c, i) => `
    <div class="rv-card"><input type="checkbox" ${c.off ? 'disabled' : dropCards.has(c.id) ? '' : 'checked'} data-card="${c.id}" aria-label="保留第 ${i + 1} 张卡片" /><button data-at="${c.a ?? ''}" title="对应的话：${escapeHtml(c.text)}">${i + 1}. ${escapeHtml(c.title)}${c.off ? `<em>没放上：${escapeHtml(c.off)}</em>` : ''}</button></div>`).join('');
}
$('#rv-cards').addEventListener('change', (e) => {
  const card = e.target.dataset.card;
  if (e.target.checked) dropCards.delete(card); else dropCards.add(card);
  updateButtons();
});
$('#rv-cards').addEventListener('click', (e) => {
  const at = e.target.closest('[data-at]')?.dataset.at;
  if (at) reveal({ words: [Number(at), Number(at)] });
});
$('#rv-styles').addEventListener('click', (e) => {
  const b = e.target.closest('[data-style]');
  if (b) { wantStyle = b.dataset.style; updateButtons(); }
});
$('#rv-sub').addEventListener('change', (e) => { wantSubtitle = e.target.checked; updateButtons(); });
$('#rv-source').addEventListener('change', (e) => { switchTo(e.target.value); });
$('#rv-unsaved button').addEventListener('click', () => { if (!app.busy || blocked) save(); });
$('#rv-stash').addEventListener('click', (e) => {
  const act = e.target.dataset.act;
  if (!act || locked()) return;
  const mine = data.stash;
  data.stash = null;
  dropStash = true;
  if (act === 'back') change((d) => { const { unsaved, ...m } = clone(mine); Object.assign(d, m, { fixes: unsaved ? { ...d.fixes, ...m.fixes } : d.fixes }); });
  scheduleSave();
  save(); // 马上存，不等：这时刷新，提示条不会又冒出来
  updateButtons();
});
$('#rv-render').addEventListener('click', async () => {
  if (app.busy) {
    if (justStarted()) return;
    stopping = true;
    updateButtons();
    return api('POST', '/api/stop').catch((err) => { stopping = false; toast(err.message); updateButtons(); });
  }
  if (launching || opening) return; // 手快双击也只出一次
  launching = true;
  updateButtons();
  try {
    if (!(await save()) || app.busy) return;
    video.pause();
    await api('POST', `/api/edits/${id}/render`, { rev, subtitle: wantSubtitle, ...(wantSubtitle && wantStyle !== data.subtitle_style ? { subtitle_style: wantStyle } : {}), drop_cards: [...dropCards] });
  } catch (err) {
    toast(err.message);
    if (err.code === 'stale_edit') await reload();
  } finally {
    launching = false;
    updateButtons();
  }
});

// ---------- 和主界面联动 ----------
/** 当前成片是从哪条素材剪出来的 */
const finalSource = () => app.videos.get(currentVersion()?.videoId)?.sourceId;
function sync() {
  if (!visible) return;
  const list = sources();
  const pick = $('#rv-source');
  pick.innerHTML = list.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join('');
  pick.hidden = list.length < 2;
  if (!list.length) {
    data = null;
    id = null;
    const waiting = [...app.videos.values()].some((v) => v.status === 'transcribing');
    return showEmpty(waiting ? '正在转写文字稿，好了会自动显示在这里。' : '导入一条有人说话的视频，这里会显示文字稿：点词就能删、恢复、改错字，改完直接重新出片。', !waiting);
  }
  if (!list.some((v) => v.id === id) || !data) load([finalSource(), app.lastEdited].find((x) => list.some((v) => v.id === x)) || list[0].id);
  else pick.value = id;
}
document.addEventListener('xj', ({ detail: ev }) => {
  if (ev.type === 'tab') {
    visible = ev.name === 'review';
    if (visible) { const had = data; sync(); if (had) refresh(); } else { video.pause(); hidePop(); save(); }
  }
  if (ev.type === 'review_final') {
    const want = finalSource();
    if (data && want && want !== id && sources().some((v) => v.id === want)) switchTo(want);
  }
  if (ev.type === 'edit_updated') {
    app.lastEdited = ev.source_id;
    if (data && ev.source_id === id && ev.rev !== rev) reload();
  }
  if (['snapshot', 'video_updated', 'video_added', 'reset'].includes(ev.type)) sync();
  // 重连后别处可能已经改过：没存上的先交上去，再取最新的
  if (ev.type === 'snapshot' && data) reload();
  if (['snapshot', 'video_updated'].includes(ev.type) && !data) handOverAll();
  if (ev.type === 'turn_done' && dirty) save(); // 干活期间没存上的改动，干完补存
  if (ev.type === 'reset') { undoStack = []; redoStack = []; if (data) reload(); } // 稿子可能清了，也可能留着没出片的修改
  if (['busy', 'turn_done', 'final'].includes(ev.type) && data && visible) { hidePop(); updateButtons(); }
});
// 发消息、退回上一版之前先把刚改的存好，免得刚改的那一下没算进去
window.xj.saveReview = save;
/** 没存上的都在应用的数据文件夹里记好了（下次打开会接着交） */
async function backedUp() {
  for (const v of sources()) if (readUnsaved(v.id) !== null && !(await noted(v.id))) return false;
  return true;
}
/** 关窗口前（Mac 应用）：存好；正忙存不进的交给服务端先收着；3 秒还没存上就看有没有记下。返回能不能放心关 */
window.xj.saveBeforeClose = async () => {
  const stored = (async () => (await save()) || (data && dirty ? handOver(id) : handOverAll()))().catch(() => false);
  await Promise.race([stored, new Promise((r) => { setTimeout(r, 3000); })]);
  return backedUp(); // 存好的已经划掉；还留着的，每一份都确认记在文件里
};
// 关页面、刷新时补交一次（关了页面也会送到）。没送到也不要紧：浏览器里记着，下次打开再交
window.addEventListener('beforeunload', () => {
  finishWord?.();
  if (data && dirty) handOver(id);
});
handOverAll(); // 素材列表可能比这个文件先到，那时的通知听不到，这里补一次
