// 单会话状态：素材/产物登记表 + SSE 广播（登记表由 library.js 持久化）
import { explainFailure } from './apiErrors.js';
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
  older: { chat: [], guestChat: [] }, // 聊天记录只留最近一段；更早的里用户说过的话、加回过什么另存在这里，"别删那句"要一直算数
  guestChat: [],     // 访客的聊天记录，和主人的分开存，互相看不到
  srcCount: 0,
  outCount: 0,
  busy: false,
  guest: false,      // 正在干的这一轮是不是演示链接访客发起的
  canRender: false,  // 能不能做动画（网页版没有渲染器）
  sseClients: new Set(),
};

/** 成片的地址带着是哪一版（v）和什么时候换上的（t） */
export const finalUrl = (id) => `/files/edit/final.mp4?v=${id}&t=${Date.now()}`;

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

/** 这些卡片、分镜里用到的图片素材编号 */
export const imagesIn = (shots) => (shots || []).filter((c) => c.template === 'image_focus' && c.params?.image).map((c) => c.params.image);

/**
 * 演示里的东西访客都能看，只有一条例外作兜底：自己或用到的任何一份素材（剪辑、底层那几版、卡片和分镜里的图片）
 * 不在小剪的数据目录里，或者已经找不到了。那是主人电脑上的文件，它和用它做出来的一切都不给访客
 */
export function outside(v) {
  if (!v?.path || !path.resolve(v.path).startsWith(path.resolve(WORKSPACE) + path.sep)) return true;
  const images = imagesIn([...(v.recipe?.inserts?.items || []), ...(v.parked?.items || []), ...(v.snapshot?.shots || [])]);
  const made = [v.edit?.source_id, v.from, ...(v.map || []).map((m) => m.source_id), ...images];
  return [...new Set(made)].some((id) => id && id !== v.id && outside(session.videos.get(id)));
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
export function broadcastVideo(type, v) {
  broadcast({ type, video: publicVideo(v) }, 'owner');
  if (!outside(v)) broadcast({ type, video: publicVideo(v, { guest: true }) }, 'guest');
}
export const broadcastBusy = () => broadcast({ type: 'busy', busy: session.busy, by: session.guest ? 'guest' : 'owner' });

/** 等用户挑风格的动画卡片：主人和访客各有一份。不传 guest 就按正在干的这一轮算 */
export const draftOf = (guest = session.guest) => (guest ? session.guestDraft : session.explainerDraft);
export function setDraft(draft, guest = session.guest) {
  session[guest ? 'guestDraft' : 'explainerDraft'] = draft;
  sessionChanged();
  broadcast({ type: 'explainer_draft', draft }, guest ? 'guest' : 'owner');
}

/** guest：给演示链接的访客看的版本：对话和主人的分开，不含数据目录以外的素材 */
export function snapshot({ guest = false } = {}) {
  return {
    type: 'snapshot',
    guest,
    sharing: !!process.env.XIAOJIAN_SHARE_PORT, // 正在演示：主人也用上传，窗口里一直提醒内容是公开的
    canRender: session.canRender,
    videos: [...session.videos.values()].filter((v) => !guest || !outside(v)).map((v) => publicVideo(v, { guest })),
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

/** 发给界面的素材信息：文字稿、剪辑稿、本机路径都不随广播发出去。演示时主人上传的素材访客也看得到，失败原因要换成给访客的说法 */
export function publicVideo(v, { guest = false } = {}) {
  const { words, map, path: _p, edit, recipe, from, sub_fixes, loud, loudTask, snapshot: _s, codefilmSnapshot: _cs, parked, sub_parked, explainer, codefilm, ...rest } = v;
  if (guest && rest.error) rest.error = explainFailure(rest.error, { guest: true }).text;
  return { ...rest, wordCount: words ? words.length : undefined, editable: !!edit, sourceId: edit?.source_id };
}
