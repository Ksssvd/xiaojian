// 会话登记表持久化：素材（含用户原文件路径）、剪辑产物、定稿、聊天记录写进 workspace/library.json，
// 应用重启后据此恢复。原子写入（先写 .tmp 再 rename），损坏时备份后按空表启动。
import fs from 'node:fs';
import path from 'node:path';
import { finalUrl, session, WORKSPACE } from './state.js';

export const SCHEMA_VERSION = 1;
const CHAT_LIMIT = 300;

export function libraryFile() {
  return path.join(WORKSPACE, 'library.json');
}

function serializeVideo(v) {
  const { words, status, error, loud, loudTask, ...rest } = v; // 文字稿另有缓存文件，状态和音量分析重启后重算
  return rest;
}

/** 超出保留条数的聊天里，用户说过的话和加回过的内容要留着 */
const olderOf = (key) => [...session.older[key], ...session[key].slice(0, -CHAT_LIMIT).filter((c) => c.role === 'user' || c.source)];

export function serialize() {
  return {
    schema_version: SCHEMA_VERSION,
    srcCount: session.srcCount,
    outCount: session.outCount,
    final: session.final,
    versions: session.versions,
    versionIndex: session.versionIndex,
    agentNotes: session.agentNotes,
    explainerDraft: session.explainerDraft,
    guestDraft: session.guestDraft,
    videos: [...session.videos.values()].map(serializeVideo),
    chat: session.chat.slice(-CHAT_LIMIT),
    guestChat: session.guestChat.slice(-CHAT_LIMIT),
    older: { chat: olderOf('chat'), guestChat: olderOf('guestChat') },
  };
}

export function saveLibrary(file = libraryFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(serialize()));
  fs.renameSync(tmp, file);
}

let timer = null;
/** 合并短时间内的多次变化，200ms 后落盘一次 */
export function scheduleSave() {
  timer ||= setTimeout(flushLibrary, 200); // 不往后推：一直有新消息时也要按时存
}
/** 马上落盘 */
export function flushLibrary() {
  clearTimeout(timer);
  timer = null;
  try {
    saveLibrary();
  } catch (err) {
    console.error('保存会话失败:', err.message);
  }
}

/** 几个文件要么一起改成、要么都不变：先各留一份，失败时换回去（换回去不占磁盘空间） */
export function backupFiles(files) {
  const list = files.map((file) => ({ file, had: fs.existsSync(file) }));
  const drop = () => { for (const { file } of list) fs.rmSync(`${file}.bak`, { force: true }); };
  try {
    for (const { file, had } of list) if (had) fs.copyFileSync(file, `${file}.bak`);
  } catch (err) { drop(); throw err; }
  return { drop, restore() { for (const { file, had } of list) { if (had) fs.renameSync(`${file}.bak`, file); else fs.rmSync(file, { force: true }); } } };
}

/** 读登记表；不存在返回 null，损坏则备份并返回 null */
export function readLibrary(file = libraryFile()) {
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (data.schema_version !== SCHEMA_VERSION || !Array.isArray(data.videos)) throw new Error('schema 不符');
    return data;
  } catch {
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    return null;
  }
}

function sameContent(a, b) {
  const fds = [];
  try {
    if (fs.statSync(a).size !== fs.statSync(b).size) return false;
    fds.push(fs.openSync(a), fs.openSync(b));
    const [x, y] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
    for (;;) {
      const n = fs.readSync(fds[0], x, 0, x.length, null);
      if (n !== fs.readSync(fds[1], y, 0, y.length, null) || x.compare(y, 0, n, 0, n)) return false;
      if (!n) return true;
    }
  } catch { return false; } finally { fds.forEach((fd) => fs.closeSync(fd)); }
}

/** 成品文件和登记的版本对齐（上次可能在换版本的一瞬间强退） */
function restoreFinalFile(v) {
  const file = path.join(WORKSPACE, 'edit', 'final.mp4');
  try {
    fs.copyFileSync(v.path, `${file}.tmp`, fs.constants.COPYFILE_FICLONE); // 每次都换：大小一样也可能是另一版。Mac 上是瞬间的，也不占空间
    fs.renameSync(`${file}.tmp`, file);
  } catch { // 磁盘满等
    fs.rmSync(`${file}.tmp`, { force: true });
    return sameContent(file, v.path);
  }
  return true;
}

/** 把登记表装回 session；文件已不存在的条目丢弃。返回需要重新排队转写的素材 */
export function applyLibrary(data) {
  session.srcCount = data.srcCount || 0;
  session.outCount = data.outCount || 0;
  session.chat = Array.isArray(data.chat) ? data.chat : [];
  session.guestChat = Array.isArray(data.guestChat) ? data.guestChat : [];
  session.older = { chat: [], guestChat: [] };
  for (const key of Object.keys(session.older)) if (Array.isArray(data.older?.[key])) session.older[key] = data.older[key];
  const sources = [];
  for (const v of data.videos) {
    if (!v?.id || !v.path || !fs.existsSync(v.path)) continue;
    const restored = { ...v, status: v.kind === 'source' && v.hasAudio ? 'transcribing' : 'ready' };
    session.videos.set(v.id, restored);
    if (v.kind === 'source' && v.hasAudio) sources.push(restored);
  }
  // 旧版没记说话时有哪些素材：按现有的算，以后再导入的不受这些话管
  const had = [...session.videos.values()].filter((v) => v.kind === 'source').map((v) => v.id);
  for (const c of [...session.chat, ...session.guestChat, ...session.older.chat, ...session.older.guestChat]) if (c?.role === 'user') c.had ||= had;
  // 成品版本：对应文件还在的才保留，当前版本的位置跟着调整；旧版登记表没有这一项，用当时的成品补一版
  const fin = data.final;
  const hasVersions = Array.isArray(data.versions) && data.versions.length > 0;
  const saved = hasVersions ? data.versions : (fin ? [{ videoId: fin.videoId, label: '成品', duration: fin.duration, at: null }] : []);
  const current = hasVersions ? data.versions[data.versionIndex] : saved[0];
  session.versions = saved.filter((x) => x?.videoId && session.videos.has(x.videoId));
  session.versionIndex = session.versions.indexOf(current); // 同一条视频可能定稿过两次，按位置认，不按编号认
  if (session.versionIndex < 0) session.versionIndex = session.versions.length - 1;
  const cur = session.versions[session.versionIndex];
  // 放不回去（磁盘满）就先不显示成品，版本记录照样留着，下次打开再放一次
  const ok = cur && restoreFinalFile(session.videos.get(cur.videoId));
  session.final = !ok ? null : fin?.videoId === cur.videoId ? fin : { videoId: cur.videoId, url: finalUrl(cur.videoId), duration: cur.duration ?? session.videos.get(cur.videoId).duration };
  session.agentNotes = Array.isArray(data.agentNotes) ? data.agentNotes : [];
  session.explainerDraft = data.explainerDraft || null;
  session.guestDraft = data.guestDraft || null;
  return sources;
}
