// 剪辑稿草稿的存取：workspace/edits/<素材ID>.json。原子写入、损坏备份；
// 词序号只对某一份文字稿有效，所以存文字稿指纹，对不上就停用旧稿。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { session, sessionChanged, WORKSPACE } from './state.js';
import { backupFiles } from './library.js';
import { emptyDoc, normalizeDoc, sameCut } from '../web/edl.js';

export const SCHEMA_VERSION = 1;
export const editsDir = () => path.join(WORKSPACE, 'edits');
const fileOf = (id) => {
  if (!/^s\d+$/.test(String(id))) throw new Error(`素材编号不对：${id}`);
  return path.join(editsDir(), `${id}.json`);
};

export function wordsHash(words) {
  return crypto.createHash('sha1').update(JSON.stringify(words.map((w) => [w.w, w.s, w.e]))).digest('hex').slice(0, 16);
}

/**
 * 读草稿（文字稿还没取回来时，按稿子自己记的指纹算，只能整份换、不能改词）：{ rev, doc, baseId, stash, stale }。baseId = 这份稿子对应的成片（没有则 null）；
 * stash = 还没出片就被换下的手动修改，最近的在最后（可以在文字稿页逐份找回）；stale = 文字稿换过，旧稿作废
 */
export function loadDraft(src) {
  const blank = { rev: 0, doc: emptyDoc(), baseId: null, stash: [], stale: false };
  const file = fileOf(src.id);
  if (!fs.existsSync(file)) return blank;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (data.schema_version !== SCHEMA_VERSION || !data.doc || !Number.isInteger(data.rev)) throw new Error('schema 不符');
  } catch {
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    return blank;
  }
  const count = src.words ? src.words.length : Infinity;
  if (src.words && data.words_hash !== wordsHash(src.words)) return { ...blank, rev: data.rev, stale: true };
  // 以前强退时编号可能被别的成片占用：那条不是从这份素材剪的，就不认
  const base = session.videos.get(data.base_id);
  const baseId = base && base.edit?.source_id !== src.id ? null : data.base_id || null;
  // unsaved：当时没能存进来的修改，找回时连改的字一起找回
  const stash = (Array.isArray(data.stash) ? data.stash : []).map((d) => ({ ...normalizeDoc(d, count), ...(d.unsaved ? { unsaved: true } : {}) }));
  return { rev: data.rev, doc: normalizeDoc(data.doc, count), baseId, stash, stale: false };
}

// 这一轮里第一次动某份稿子之前，先记下它原来的样子，点停止时照着还原。
// 动手前才记，不在开始时统一记：刚打开应用时有的文字稿还没读回来，那时记不到
let journal = null;
const readRaw = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } };
export const trackDrafts = () => (journal = new Map());
/** 还原成 raw 记下的样子（null = 原来没有稿子）；改过的错字留最新的。没变过返回 null，变了返回新版本号 */
export function putBackDraft(id, raw) {
  const file = fileOf(id);
  const cur = readRaw(file);
  if (!cur || cur.rev === raw?.rev) return null;
  const old = raw || { ...cur, base_id: null, stash: [], doc: emptyDoc() };
  const fixes = cur.words_hash === old.words_hash ? cur.doc?.fixes || {} : old.doc.fixes;
  // 干活期间收下的、用户没存上的修改不能跟着撤掉
  const stash = [...(old.stash || []), ...(cur.stash || []).filter((d) => d.unsaved && !(old.stash || []).some((s) => JSON.stringify(s) === JSON.stringify(d)))];
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...old, rev: cur.rev + 1, doc: { ...old.doc, fixes }, stash }));
  fs.renameSync(`${file}.tmp`, file);
  return cur.rev + 1;
}
/** 所有稿子记着的成片编号里最大的一个。登记表没存上就强退时，新成片要从它后面编号，不然旧稿会认错成片 */
export function lastBaseNumber() {
  if (!fs.existsSync(editsDir())) return 0;
  return Math.max(0, ...fs.readdirSync(editsDir()).filter((f) => /^s\d+\.json$/.test(f)).map((f) => Number(/^v(\d+)$/.exec(readRaw(path.join(editsDir(), f))?.base_id)?.[1] || 0)));
}
export const draftFile = fileOf;

/**
 * 记下用户把哪些剪掉的词加回来了（back）、自己删了哪些（free）、又撤回了哪些删除（undo），以后剪这条素材时照着办。
 * 谁改的记在谁那边：访客删了又恢复，动不了主人要留的。
 * 跟聊天记录放在一起，先后顺序才对得上；界面上不显示
 */
export function noteKept(src, { back = [], free = [], undo = [] }, guest = session.guest) {
  const chat = guest ? session.guestChat : session.chat;
  const hash = wordsHash(src.words);
  const last = chat.at(-1);
  if (last?.role === 'note' && last.source === src.id && last.hash === hash) { // 连着改的合成一条
    const undone = [...undo, ...back];
    last.back = [...new Set([...last.back.filter((i) => !free.includes(i)), ...back])];
    last.free = [...new Set([...last.free.filter((i) => !undone.includes(i)), ...free])];
    last.undo = [...new Set([...(last.undo || []).filter((i) => !free.includes(i)), ...undo])];
  } else chat.push({ role: 'note', text: 'kept', source: src.id, hash, back, free, undo });
  sessionChanged();
}

/** 写草稿，版本号 +1。byUser：用户自己在文字稿页改的，停止这一轮活时不撤；guest：改的人是演示链接的访客。expectRev 传了就校验：别处先改过则抛 409 */
export function saveDraft(src, doc, { baseId, expectRev, stash, byUser = false, guest = false, hash } = {}) {
  const cur = loadDraft(src);
  if (expectRev !== undefined && expectRev !== cur.rev) {
    throw Object.assign(new Error('文字稿已经在别处更新过，已为你刷新到最新'), { status: 409, code: 'stale_edit' });
  }
  const next = { rev: cur.rev + 1, doc: normalizeDoc(doc, src.words ? src.words.length : Infinity), baseId: baseId === undefined ? cur.baseId : baseId, stash: stash === undefined ? cur.stash : stash };
  fs.mkdirSync(editsDir(), { recursive: true });
  const file = fileOf(src.id);
  if (journal && !byUser && !journal.has(src.id)) journal.set(src.id, readRaw(file));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    schema_version: SCHEMA_VERSION, source_id: src.id, words_hash: src.words ? wordsHash(src.words) : hash || readRaw(file)?.words_hash, rev: next.rev, base_id: next.baseId, doc: next.doc, stash: next.stash,
  }));
  fs.renameSync(tmp, file);
  if (byUser && src.words) {
    const [was, now] = [new Set(cur.doc.cutWords), new Set(next.doc.cutWords)];
    const base = new Set(session.videos.get(cur.baseId)?.edit?.doc.cutWords || []); // 成片里确实剪掉过的才算加回来，刚点删又点回来的不算
    const undo = cur.doc.cutWords.filter((i) => !now.has(i));
    const free = next.doc.cutWords.filter((i) => !was.has(i));
    if (undo.length || free.length) noteKept(src, { back: undo.filter((i) => base.has(i)), free, undo }, guest);
  }
  return next;
}

/**
 * 收下页面上没确认存好的修改（关页面、断网、和别处撞上了）。只要它是接着现在这份改的就直接存；
 * 别处已经改过、或正在干活，就放进"可找回"，绝不丢。prev：页面在它之前发出、还没等到回音的那一份
 */
export function keepUnsaved(src, doc, { rev, prev, busy = false, guest = false } = {}) {
  const cur = loadDraft(src);
  const clean = (d) => normalizeDoc(d, src.words.length);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const mine = clean(doc);
  if (same(mine, cur.doc)) return cur;
  if (!busy && (rev === cur.rev || (prev && same(clean(prev), cur.doc)))) return saveDraft(src, mine, { byUser: true, guest });
  const item = { ...mine, unsaved: true };
  if (cur.stash.some((d) => same(d, item))) return cur;
  return saveDraft(src, cur.doc, { stash: [...cur.stash, item].slice(-10), byUser: true });
}

/** 待找回的 s 是否已经包含在 doc 里（可以不用再留）：剪法一样，而且没有自己独有的改字 */
export const covers = (doc, s) => sameCut(s, doc) && !(s.unsaved && JSON.stringify(s.fixes) !== JSON.stringify(doc.fixes));

/**
 * 重置会话：成片都没了，稿子不再对应任何一版。已经出过片的稿子回到没剪的样子（错字保留），
 * 还没出片的修改和待找回的稿子原样留着。文字稿还没读回来的素材也一并处理
 */
export function resetDrafts(sources) {
  const ready = [];
  for (const src of sources) {
    const file = fileOf(src.id);
    if (!fs.existsSync(file)) continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const base = session.videos.get(data.base_id)?.edit?.doc;
      if (base && sameCut(data.doc, base)) data.doc = { ...emptyDoc(), fixes: data.doc.fixes || {} };
      else if (!data.doc) throw new Error('没有稿子');
    } catch {
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      continue;
    }
    // 先全部写成临时文件；有一个写不进去（比如磁盘满）就抛出去，所有原稿都还没动
    Object.assign(data, { base_id: null, rev: data.rev + 1 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
    ready.push(file);
  }
  const backup = backupFiles(ready);
  try {
    for (const file of ready) fs.renameSync(`${file}.tmp`, file);
  } catch (err) { backup.restore(); throw err; }
  backup.drop();
}

/** 应用改过的错字；改成空的词不显示在字幕里 */
export function applyFixes(words, fixes) {
  if (!fixes || !Object.keys(fixes).length) return words;
  return words.map((w, i) => (fixes[i] === undefined ? w : { ...w, w: fixes[i] })).filter((w) => w.w);
}
