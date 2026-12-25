// 单会话状态：素材/产物登记表 + SSE 广播（登记表由 library.js 持久化）
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Mac 应用里代码目录只读，工作区由 Electron 通过 CLIP_WORKSPACE 指到用户数据目录
export const WORKSPACE = process.env.CLIP_WORKSPACE || path.join(ROOT, 'workspace');

export const session = {
  videos: new Map(), // id -> { id, kind: 'source'|'output', origin?: 'upload'|'import', name, path, url, duration, width, height, fps, hasAudio, status, words?, language?, map? }
  final: null,       // { videoId, url }
  versions: [],      // 成品版本：{ videoId, label, duration, at }，按先后排列
  versionIndex: -1,  // 当前成品是第几版；撤销 / 恢复只移动它
  agentNotes: [],    // 用户在对话之外做的改动（手动剪、撤销…），随下一条消息告诉 AI
  explainerDraft: null, // 等用户选风格的动画：{ id, title, seconds, aspect, theme, sfx, previews, shots }
  guestDraft: null,  // 演示链接访客自己的那一份，结构同上
  chat: [],          // 聊天记录（重启后回显）：{ role: 'user'|'agent'|'tool'|'note', text, name?, phase? }
  guestChat: [],     // 访客的聊天记录，和主人的分开存，互相看不到
  srcCount: 0,
  outCount: 0,
  busy: false,
  guest: false,      // 正在干的这一轮是不是演示链接访客发起的
  canRender: false,  // 能不能做动画（网页版没有渲染器）
  sseClients: new Set(),
};

const listeners = new Set();
/** 登记表变化时通知持久化层 */
export function onSessionChange(fn) {
  listeners.add(fn);
}
export function sessionChanged() {
  for (const fn of listeners) fn();
}

export function nextSourceId() {
  return `s${++session.srcCount}`;
}

export function nextOutputId() {
  return `v${++session.outCount}`;
}

/** 只有主人能看能改的：从本机导入的素材、用它剪出来的，以及主人自己做的动画或代码成片 */
export function ownerOnly(v) {
  if (v.origin === 'import' || (v.explainer && !v.snapshot?.guest) || (v.codefilm && !v.codefilmSnapshot?.guest)) return true;
  const made = [v.edit?.source_id, ...(v.map || []).map((m) => m.source_id)].filter((id) => id && id !== v.id);
  // 用什么做的就跟着什么走；素材已经不在了就认不出来历，按主人的算
  if (made.some((id) => !session.videos.has(id) || ownerOnly(session.videos.get(id)))) return true;
  const from = session.videos.get(v.from);
  return !!from && ownerOnly(from);
}

/** 推给打开着的界面。to：all 所有人；owner / guest 只给主人 / 只给访客 */
export function broadcast(event, to = 'all') {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of [...session.sseClients]) {
    if (to !== 'all' && (to === 'guest') !== !!res.isGuest) continue;
    try {
      res.write(payload);
    } catch {
      session.sseClients.delete(res);
    }
  }
}
/** 对话内容、进度、报错只给发起这一轮的那一方看 */
export const broadcastTurn = (event) => broadcast(event, session.guest ? 'guest' : 'owner');
/** 主人的本机素材（含用它剪出来的）不出现在访客的界面上 */
export const broadcastVideo = (type, v) => broadcast({ type, video: publicVideo(v) }, ownerOnly(v) ? 'owner' : 'all');
export const broadcastBusy = () => broadcast({ type: 'busy', busy: session.busy, by: session.guest ? 'guest' : 'owner' });

/** 等用户挑风格的动画卡片：主人和访客各有一份。不传 guest 就按正在干的这一轮算 */
export const draftOf = (guest = session.guest) => (guest ? session.guestDraft : session.explainerDraft);
export function setDraft(draft, guest = session.guest) {
  session[guest ? 'guestDraft' : 'explainerDraft'] = draft;
  sessionChanged();
  broadcast({ type: 'explainer_draft', draft }, guest ? 'guest' : 'owner');
}

/** guest：给演示链接的访客看的版本，不含主人的对话和本机素材 */
export function snapshot({ guest = false } = {}) {
  return {
    type: 'snapshot',
    guest,
    canRender: session.canRender,
    videos: [...session.videos.values()].filter((v) => !guest || !ownerOnly(v)).map(publicVideo),
    final: session.final,
    versions: publicVersions(),
    explainerDraft: draftOf(guest),
    busy: session.busy,
    busyBy: session.guest ? 'guest' : 'owner',
    chat: guest ? session.guestChat : session.chat,
  };
}

export function publicVersions() {
  return { list: session.versions, index: session.versionIndex };
}

/** 发给界面的素材信息：文字稿、剪辑稿、本机路径都不随广播发出去 */
export function publicVideo(v) {
  const { words, map, path: _p, edit, recipe, from, sub_fixes, loud, loudTask, snapshot: _s, codefilmSnapshot: _cs, parked, sub_parked, explainer, codefilm, ...rest } = v;
  return { ...rest, wordCount: words ? words.length : undefined, editable: !!edit, sourceId: edit?.source_id };
}
