// 小剪服务端：素材导入/上传、转写、聊天(SSE)、设置、导出、静态托管
// 网页版：node server/index.js；Mac 应用：Electron 主进程调用 startServer()
import './env.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import {
  session, broadcast, broadcastTurn, broadcastBusy, broadcastVideo, draftOf, snapshot, publicVideo, publicVersions, nextSourceId, onSessionChange, imagesIn, outside, sessionChanged, WORKSPACE, ROOT,
} from './state.js';
import { probe } from './media.js';
import { lightCopy } from './light.js';
import { GUEST_UPLOAD, hasRoom, takeRoom } from './guestDisk.js';
import { transcribe, transcribeProvider, NO_SPEECH_MSG } from './transcribe.js';
import { createAgent, resolveModel, requiredKeyForModel, DEFAULT_MODEL, SESSIONS_DIR } from './agent.js';
import { configFile, loadSettingsIntoEnv, saveSettings, publicSettings } from './settings.js';
import { readLibrary, applyLibrary, scheduleSave, flushLibrary } from './library.js';
import { explainApiError, errorFields, explainFailure, plainError } from './apiErrors.js';
import { loudGapsOf, renderDraft, moveVersion, commitVersion, finalSrt, noteForAgent, withAgentNotes, keepOutputsOnSuccess, markTurn, undoTurn, recipeOf, fillSpans } from './editor.js';
import { keepUnsaved, loadDraft, saveDraft, resetDrafts, lastBaseNumber, wordsHash } from './edits.js';
import { analyze, contentCuts, withFixes } from './cleanup.js';
import { confirmAndRegister, registerExplainerOutput, unreadNote } from './tools.js';
import { quickEditExplainer } from './explainer/pipeline.js';
import { buildStandaloneHtml } from './explainer/codefilm.js';
import { loadProject } from './explainer/project.js';
import { VOICES } from './explainer/tts.js';
import { SFX_LEVELS } from './explainer/sfx.js';
import { BGM_OPTIONS, soundNote } from './explainer/bgm.js';
import { THEMES, getTemplate } from '../web/explainer/catalog.js';
import { SUBTITLE_STYLES } from '../web/subtitleStyles.js';
import { cardText, cardTitle } from './inserts.js';
import { beginTask, currentTask, endTask, runInTask, stopTask } from './task.js';
import { scrubSavedKeys } from './sessionStore.js';

export { GUEST_UPLOAD };

const UPLOAD_DIR = path.join(WORKSPACE, 'uploads');
const EDIT_DIR = path.join(WORKSPACE, 'edit');
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac']);
const MEDIA_EXTS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', ...AUDIO_EXTS, ...IMAGE_EXTS]);
const MAX_IMPORT = 20;

/** 统一错误结构 {"error":{"code","message"}} */
function sendError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

/**
 * 只允许 Mac 应用自己的窗口调用的接口（设置 / Key、导入本机文件、预览本机文件、导出到下载文件夹）。
 * Mac 应用每次启动随机生成一个通行证，只加在应用自己的窗口发出的请求上；
 * 通过分享链接进来的访客没有通行证，一律拒绝。网页版（npm start，没有通行证）保持原样。
 */
export function isLocalRequest(req) {
  const token = process.env.XIAOJIAN_LOCAL_TOKEN;
  return !token || req.get('x-xiaojian-local') === token;
}
function localOnly(req, res, next) {
  if (isLocalRequest(req)) return next();
  return sendError(res, 403, 'forbidden', '演示链接里不能使用这个功能');
}

/** 业务错误自带状态码和编号就照用，否则按 500 处理 */
function sendFail(res, err) {
  return sendError(res, err.status || 500, err.code && err.status ? err.code : 'internal_error', err.status ? err.message : '服务出错了，请重试');
}

/** 来源在演示数据目录以外的（见 outside），访客不能看也不能改 */
function sourceFor(req) {
  const v = session.videos.get(req.params.id);
  if (!v || v.kind !== 'source') throw Object.assign(new Error('找不到这个素材'), { status: 404, code: 'not_found' });
  if (outside(v) && !isLocalRequest(req)) throw Object.assign(new Error('演示链接里不能查看本机素材的文字稿'), { status: 403, code: 'forbidden' });
  if (!v.words?.length) throw Object.assign(new Error(v.status === 'transcribing' ? '文字稿还在转写，稍等一下' : '这个素材没有识别到说话内容'), { status: 409, code: 'no_transcript' });
  return v;
}

/**
 * 界面上直接触发的长任务（重新出片、动画确认生成）。和对话共用一把忙碌锁，同一时间只做一件事；
 * 接口立刻返回，进度和结果走事件流。
 * again：失败后去哪里再试一次，{ hint 说明, tab 对应的页面 }
 */
function startJob(req, res, again, job) {
  if (session.busy) return sendError(res, 409, 'busy', '小剪正在干活，等它做完这一轮再试');
  if (guestDiskLow(req, res)) return;
  startTurn(req);
  res.json({ ok: true });
  const say = (message) => {
    logChat({ role: 'agent', text: message });
    broadcastTurn({ type: 'text', delta: message });
  };
  runInTask(() => keepOutputsOnSuccess(() => job((text) => broadcastTurn({ type: 'status', text }))))
    .then(say)
    .catch((err) => {
      if (!err.stopped && !currentTask()?.ctrl.signal.aborted) return fail(err.message, again);
      broadcastTurn({ type: 'job_stopped' });
      say('已经停下了，当前成品没有变。');
    })
    .finally(endTurn);
}

let turnStart = null;
let turnMessage = null; // 这一轮用户说的话，失败后重试用
/** 占住忙碌锁，开始一轮活（对话，或界面按钮触发的长任务） */
function startTurn(req) {
  session.busy = true;
  session.guest = !isLocalRequest(req);
  beginTask({ guest: session.guest });
  turnStart = markTurn();
  broadcastBusy();
}
function endTurn() {
  if (!session.busy) return;
  // 点了停止：这一轮还没定稿的改动全部撤掉，不然下次再剪会接着用户已经喊停的那份稿子剪
  let text = '';
  try {
    if (currentTask()?.ctrl.signal.aborted && undoTurn(turnStart)) text = '这一轮还没定稿的改动都撤掉了。';
  } catch { // 磁盘满等。无论如何要解除忙碌，不然界面再也用不了
    text = '停下了，但这一轮的改动没能全部撤掉，可能是磁盘满了。请腾出空间，再到「文字稿」页看一眼。';
  }
  if (text) {
    logChat({ role: 'agent', text });
    broadcastTurn({ type: 'text', delta: text });
  }
  session.busy = false;
  turnMessage = null;
  for (const who of ['owner', 'guest']) if (agents[who].stale) agents[who] = {};
  endTask();
  logChat({ role: 'note', text: 'turn_end' });
  broadcast({ type: 'turn_done' });
}

// ---------- 聊天记录（重启后回显） ----------
function logChat(entry) {
  const chat = session.guest ? session.guestChat : session.chat;
  const last = chat[chat.length - 1];
  // 流式文字合并进同一条
  if (entry.role === 'agent' && last?.role === 'agent') last.text += entry.text;
  else chat.push(entry);
  sessionChanged();
}

// ---------- 失败提示：留在对话里，重启后还在；只给界面看，不进发给模型的对话 ----------
/** retry：点「重试」时做什么；hint / tab：不能直接重试的，告诉用户去哪里再试 */
function fail(message, { retry, hint, tab, video, about = '', guest = session.guest } = {}) {
  console.error('[失败]', plainError(message));
  const { text: why, settings } = explainFailure(message, { guest, canSet: !!configFile() });
  const text = about + why; // 文件名不参与判断原因
  const chat = guest ? session.guestChat : session.chat;
  const item = { role: 'error', id: crypto.randomUUID(), text: hint ? `${text.replace(/。$/, '')}。${hint}` : text, ...(settings && { settings }), ...(retry && { retry }), ...(tab && { tab }), ...(video && { video }) };
  const to = guest ? 'guest' : 'owner';
  // 同一条素材每次重开都会再转写：还是老原因就不重复提示
  if (video && chat.some((c) => c.role === 'error' && c.video === video && c.text === item.text && !c.retry === !retry)) return broadcast({ type: 'error', message: text }, to);
  if (retry) settleErrors(guest, (r) => r.kind === retry.kind && r.video === retry.video);
  chat.push(item);
  sessionChanged();
  broadcast({ type: 'error', message: text, item }, to);
}
/** 已经重试过、或者不用再重试的，收起「重试」按钮，文字留着 */
function settleErrors(guest, match) {
  const list = (guest ? session.guestChat : session.chat).filter((c) => c.role === 'error' && c.retry && match(c.retry));
  if (!list.length) return;
  for (const c of list) delete c.retry;
  sessionChanged();
  broadcast({ type: 'error_settled', ids: list.map((c) => c.id) }, guest ? 'guest' : 'owner');
}
/** 是不是访客上传的：转写没成，要告诉上传的那一方 */
const fromGuest = (v) => !!v.guest;

// ---------- 素材登记 ----------
async function registerSource(filePath, { origin, name, guest = false }) {
  const info = await probe(filePath);
  const isImage = IMAGE_EXTS.has(path.extname(filePath).toLowerCase());
  if (isImage) Object.assign(info, { duration: 0, hasAudio: false });
  const id = nextSourceId();
  const video = {
    id, kind: 'source', origin, name, path: filePath, isImage, ...(guest ? { guest } : {}),
    url: origin === 'upload' ? `/files/uploads/${path.basename(filePath)}` : `/api/media/${id}`,
    status: info.hasAudio ? 'transcribing' : 'ready',
    ...info,
  };
  session.videos.set(id, video);
  sessionChanged();
  broadcastVideo('video_added', video);
  if (info.hasAudio) queueTranscribe(video);
  return video;
}

function retranscribe(v) {
  settleErrors(fromGuest(v), (r) => r.video === v.id);
  v.status = 'transcribing';
  delete v.error;
  broadcastVideo('video_updated', v);
  queueTranscribe(v);
}

let warmUp = Promise.resolve();
function queueTranscribe(video) {
  transcribe(video.path, {
    onProgress: (sec) => broadcast({ type: 'transcribe_progress', id: video.id, sec, duration: video.duration }),
  })
    .then((result) => {
      video.words = result.words;
      delete video.loud; // 文字稿变了，停顿的位置也变了，音量结果要重算
      video.language = result.language;
      video.status = 'ready';
      delete video.error;
      try { fillSpans(video); } catch (err) { console.error('补记留着的画面失败:', err.message); }
      settleErrors(fromGuest(video), (r) => r.video === video.id);
      broadcastVideo('video_updated', video);
      warmUp = warmUp.then(() => loudGapsOf(video)); // 后台先量好音量，打开文字稿页时不用等；一个一个来，不抢电脑性能
    })
    .catch((err) => {
      video.status = 'error';
      video.error = explainFailure(err.message, { guest: fromGuest(video), canSet: !!configFile() }).text;
      broadcastVideo('video_updated', video);
      transcribeFailed(video);
    });
}
/** 没人说话的视频再转写也一样，不给「重试」 */
function transcribeFailed(video) {
  fail(video.error, { about: `【${video.name}】`, guest: fromGuest(video), video: video.id, ...(video.error !== NO_SPEECH_MSG && { retry: { kind: 'transcribe', video: video.id } }) });
}

// share-demo.sh 开演示前会在安装包里找 xiaojian-demo-rules-2 这个记号，没有就是还没有下面这条规则的旧版，不给开。规则再变时两边一起加一
/** 导入用户本机文件（Mac 应用拖入、拖到 Dock 图标）：不复制，直接读原文件。演示时关掉：访客能看到演示里的一切，主人电脑上的文件不能从这里进来 */
export async function importPaths(paths) {
  if (process.env.XIAOJIAN_SHARE_PORT) throw Object.assign(new Error('演示中不能直接导入本机文件，请在小剪窗口里上传；拿到链接的人都能看到'), { status: 403, code: 'forbidden' });
  if (!Array.isArray(paths) || !paths.length) throw Object.assign(new Error('没有要导入的文件'), { code: 'invalid_request' });
  if (paths.length > MAX_IMPORT) throw Object.assign(new Error(`一次最多导入 ${MAX_IMPORT} 个文件`), { code: 'too_many_files' });
  const added = [];
  const skipped = [];
  for (const raw of paths) {
    const p = typeof raw === 'string' ? path.resolve(raw) : '';
    const name = path.basename(p);
    if (!p || !path.isAbsolute(raw)) {
      skipped.push({ name: String(raw), reason: '路径不合法' });
      continue;
    }
    if (!MEDIA_EXTS.has(path.extname(p).toLowerCase())) {
      skipped.push({ name, reason: '不是支持的视频/音频/图片格式' });
      continue;
    }
    let st;
    try { st = fs.statSync(p); } catch { st = null; }
    if (!st?.isFile()) {
      skipped.push({ name, reason: '文件不存在' });
      continue;
    }
    const existing = [...session.videos.values()].find((v) => v.kind === 'source' && v.path === p);
    if (existing) {
      skipped.push({ name, reason: '已经导入过' });
      continue;
    }
    try {
      added.push(publicVideo(await registerSource(p, { origin: 'import', name })));
    } catch {
      skipped.push({ name, reason: '无法解析（文件可能损坏）' });
    }
  }
  return { videos: added, skipped };
}

const RETRY_NOTE = '[系统备注：下面这句话之前没做完就中断了，用户点了重试。已经做完的步骤不要重做，接着做剩下的\n]\n\n';
/** 把用户的一句话交给 AI。again：上次没成，再来一次（对话里不重复显示这句话） */
async function runChat(req, res, message, { again = false } = {}) {
  // 在第一次 await 之前同步占位，防止并发请求建出两个 Agent
  startTurn(req);
  turnMessage = message;
  const retry = { kind: 'chat', message };
  // had：说这句话时已经有哪些素材。没点名的"别删"只管这些，不套到以后导入的
  if (!again) logChat({ role: 'user', text: message, had: [...session.videos.values()].filter((v) => v.kind === 'source' && (!session.guest || !outside(v))).map((v) => v.id) });
  try {
    const { agent } = await ensureAgent(session.guest ? 'guest' : 'owner');
    runInTask(() => agent.send(`${again ? RETRY_NOTE : ''}${withAgentNotes(message)}`)).catch((err) => {
      fail(err.message, { retry });
      endTurn();
    });
  } catch (err) {
    fail(err.message, { retry });
    endTurn();
  }
  res.json({ ok: true }); // 没成的原因已经留在对话里
}

/**
 * 跨站与 DNS 重绑定防护：
 * 1) 非分享模式：Host 必须是 127.0.0.1 或 localhost，防恶意域名 DNS 重绑定；
 * 2) 所有会改动内容的请求：若浏览器带了 Origin 头，必须与当前 Host（或反向代理 X-Forwarded-Host）同源。
 */
function checkCaller(req, res, next) {
  const rawHost = (req.get('host') || '').toLowerCase();
  const hostName = rawHost.replace(/:\d+$/, '');
  if (!process.env.XIAOJIAN_SHARE_PORT && rawHost && hostName !== '127.0.0.1' && hostName !== 'localhost') {
    return sendError(res, 403, 'forbidden_host', '仅允许本机地址访问');
  }
  // 没在演示就没有访客：不是小剪自己的窗口，什么都不给
  if (!process.env.XIAOJIAN_SHARE_PORT && !isLocalRequest(req)) return sendError(res, 403, 'forbidden', '小剪没有在演示');
  if (!['GET', 'HEAD'].includes(req.method)) {
    const origin = req.get('origin');
    if (origin) {
      try {
        const originHost = new URL(origin).host.toLowerCase();
        const forwardedHost = (req.get('x-forwarded-host') || '').split(',')[0].trim().toLowerCase();
        if (originHost !== rawHost && (!forwardedHost || originHost !== forwardedHost)) {
          return sendError(res, 403, 'forbidden_origin', '禁止跨站调用接口');
        }
      } catch {
        return sendError(res, 403, 'forbidden_origin', '请求来源不合法');
      }
    }
  }
  next();
}

const GB = 1024 ** 3;
const sizeText = (n) => (n >= GB ? `${+(n / GB).toFixed(1)} GB` : `${Math.floor(n / 1024 / 1024)} MB`);
/** 访客要小剪干活前：每条成片都占硬盘，主人的剩余空间不够就不开始。拦下了返回 true */
function guestDiskLow(req, res) {
  if (isLocalRequest(req) || hasRoom()) return false;
  sendError(res, 507, 'disk_low', '对方电脑的剩余空间不够了，暂时不能剪');
  return true;
}
let guestIncoming = 0; // 正在收的上传：先占住总额度，同时传几批也不会超
function guestQuota(req, res, next) {
  if (isLocalRequest(req)) return next();
  const refuse = (status, code, message) => {
    sendError(res, status, code, message);
    req.resume(); // 边收边丢一小会儿，让对方的浏览器来得及看到原因
    setTimeout(() => req.complete || req.destroy(), 3000).unref();
  };
  const size = Number(req.get('content-length'));
  if (!(size > 0)) return refuse(411, 'length_required', '上传失败，请换个浏览器再试');
  const used = [...session.videos.values()].filter(fromGuest).reduce((n, v) => n + (fs.statSync(v.path, { throwIfNoEntry: false })?.size || 0), 0);
  if (used + guestIncoming + size > GUEST_UPLOAD.total) return refuse(413, 'quota_exceeded', `演示链接里总共最多上传 ${sizeText(GUEST_UPLOAD.total)}，放不下这些了`);
  const release = takeRoom(size);
  if (!release) return refuse(507, 'disk_low', '对方电脑的剩余空间不够了，暂时不能上传');
  // 半天没有内容过来就断开，不让一个连接一直占着额度
  req.setTimeout(GUEST_UPLOAD.idle, () => req.destroy());
  req.once('end', () => req.setTimeout(0));
  guestIncoming += size;
  let got = 0;
  const id = String(req.query.id || '').slice(0, 40);
  const report = setInterval(() => broadcast({ type: 'upload_progress', id, got, total: size }, 'guest'), 1000);
  res.once('close', () => { guestIncoming -= size; release(); clearInterval(report); });
  next();
  req.on('data', (chunk) => { got += chunk.length; }); // 放在 next 之后：先让上传接上，才不会漏掉开头
}

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi']);
/**
 * 把视频发给访客：在线看给小画面版，下载（带 ?full）给原画质。
 * file 是内容不会再变的文件，它不在了就 404，绝不换别的文件来顶。keep：这个地址永远对应这个文件，浏览器可以存着，时间线缩略图不用再下一遍
 */
async function sendVideo(req, res, file, keep) {
  let light = null;
  if (req.query.full === undefined) {
    try { light = await lightCopy(file, res); } catch { /* 做不出来就给原片 */ }
    if (res.destroyed) return;
  }
  const send = (p, cache, failed) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'video/mp4', 'Cache-Control': cache });
    res.sendFile(p, { dotfiles: 'allow', cacheControl: false }, (err) => { if (err && !res.headersSent) failed(); });
  };
  const original = () => send(file, 'no-cache', () => res.status(404).end());
  if (light) send(light, keep ? 'private, max-age=3600' : 'no-cache', original);
  else original();
}
const lightForGuest = (dir) => async (req, res, next) => {
  let name;
  try { name = decodeURIComponent(req.path).slice(1); } catch { return next(); }
  if (isLocalRequest(req) || req.query.full !== undefined || name !== path.basename(name) || name.startsWith('.') || !VIDEO_EXTS.has(path.extname(name).toLowerCase())) return next();
  const file = path.join(dir, name);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return next();
  return sendVideo(req, res, file, true);
};
/**
 * final.mp4 换版本时会被整个换掉，排队期间就可能变成另一版。所以访客要成片时，
 * 按地址里的 v 找到那一版自己的文件，不读 final.mp4。没写 v 的（下载按钮）给当前这一版。
 * 来源在演示数据目录以外的，哪一版都不给（见 outside）
 */
function finalForGuest(req, res) {
  const id = req.query.v === undefined ? session.final?.videoId : String(req.query.v);
  const v = session.videos.get(id);
  if (outside(v) || (session.final?.videoId !== id && !session.versions.some((x) => x.videoId === id))) return res.status(403).end();
  return sendVideo(req, res, v.path, req.query.v !== undefined);
}

/** 风格预览图里用到的图片都在演示数据目录里 */
function draftInside(draft) {
  try { return !imagesIn(loadProject(draft.id).shots).some((id) => outside(session.videos.get(id))); } catch { return false; }
}

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(ROOT, 'web')));
  app.use(['/api', '/files'], checkCaller); // 放在所有接口和成片、素材文件之前

  // 只公开上传的素材和剪辑产物；禁止嗅探类型，解码后拦截任何 .json（防 %2ejson 绕过）
  const safeStaticHeaders = (res) => res.setHeader('X-Content-Type-Options', 'nosniff');
  app.use('/files/uploads', (req, res, next) => {
    let decoded;
    try { decoded = decodeURIComponent(req.path); } catch { return res.status(400).end(); }
    if (/\.json$/i.test(decoded)) return res.status(404).end();
    next();
  }, lightForGuest(UPLOAD_DIR), express.static(UPLOAD_DIR, { dotfiles: 'deny', setHeaders: safeStaticHeaders }));
  // 演示里做出来的访客都能看；来源在演示数据目录以外的不给
  app.use('/files/edit', (req, res, next) => {
    if (isLocalRequest(req)) return next();
    let name;
    try { name = decodeURIComponent(req.path).slice(1); } catch { return res.status(400).end(); }
    if (name.includes('/')) return res.status(403).end();
    const v = [...session.videos.values()].find((x) => x.kind === 'output' && path.basename(x.path).toLowerCase() === name.toLowerCase());
    // 只放行登记过的：正在写的半成品、强退留下的文件都还没登记
    const open = v ? !outside(v) : name === 'final.mp4' || [session.guestDraft, session.explainerDraft].some((d) => d && name.startsWith(`preview_${d.id}_`) && draftInside(d));
    if (!open) return res.status(403).end();
    if (name === 'final.mp4') return finalForGuest(req, res);
    next();
  }, lightForGuest(EDIT_DIR), express.static(EDIT_DIR, { dotfiles: 'deny', setHeaders: safeStaticHeaders }));

  // ---------- 网页版上传（会复制一份到工作区） ----------
  const storage = multer.diskStorage({
    destination: UPLOAD_DIR,
    filename(req, file, cb) {
      const base = Buffer.from(file.originalname, 'latin1').toString('utf8');
      const safe = base.replace(/[^\w.一-鿿-]+/g, '_');
      const rand = crypto.randomBytes(4).toString('hex');
      cb(null, `${Date.now()}_${rand}_${safe}`);
    },
  });
  const receive = (fileSize) => multer({ storage, limits: { fileSize, files: 10, fields: 0 } }).array('files', 10);
  const forOwner = receive(2 * GB);

  app.post('/api/upload', guestQuota, (req, res, next) => (isLocalRequest(req) ? forOwner : receive(GUEST_UPLOAD.file))(req, res, next), async (req, res) => {
    const files = req.files || [];
    const added = [];
    const skipped = []; // 和 Mac 版导入一样：坏文件跳过并说明，不连累好文件
    for (const f of files) {
      const name = path.basename(f.path).replace(/^\d+_[0-9a-f]{8}_/, '');
      try {
        if (!MEDIA_EXTS.has(path.extname(f.path).toLowerCase())) throw Object.assign(new Error(), { reason: '不是支持的视频/音频/图片格式' });
        added.push(publicVideo(await registerSource(f.path, { origin: 'upload', name, guest: !isLocalRequest(req) })));
      } catch (err) {
        fs.rmSync(f.path, { force: true });
        skipped.push({ name, reason: err.reason || '无法解析（文件可能损坏）' });
      }
    }
    if (skipped.length && !added.length) return sendError(res, 400, 'invalid_media', skipped.map((s) => `${s.name}：${s.reason}`).join('；'));
    res.json({ videos: added, skipped });
  });

  // ---------- Mac 应用导入本机文件 ----------
  app.post('/api/import', localOnly, async (req, res) => {
    try {
      res.json(await importPaths(req.body?.paths));
    } catch (err) {
      sendError(res, err.status || 400, err.code || 'import_failed', err.message);
    }
  });

  // 导入的素材不在工作区里，按登记 ID 提供预览（只放行已登记的素材；允许隐藏目录内的已登记路径）
  app.get('/api/media/:id', localOnly, (req, res) => {
    const v = session.videos.get(req.params.id);
    if (!v || v.kind !== 'source') return sendError(res, 404, 'not_found', '找不到这个素材');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(v.path, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) sendError(res, 404, 'not_found', '素材文件已不存在');
    });
  });

  // ---------- SSE ----------
  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.isGuest = !isLocalRequest(req);
    res.write(`data: ${JSON.stringify(snapshot({ guest: res.isGuest }))}\n\n`);
    session.sseClients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ping);
      session.sseClients.delete(res);
    });
  });

  // ---------- 设置 ----------
  app.get('/api/settings', localOnly, (req, res) => res.json(settingsView()));

  app.post('/api/settings', localOnly, (req, res) => {
    try {
      saveSettings(req.body || {});
      dropAgents(); // 换了 Key，下一轮对话用新 Key 重建 Agent
      // 之前因为缺 Key/服务报错导致转写失败的素材，填好后自动重试（跳过确认“没人说话”的视频，避免重复计费）
      for (const v of session.videos.values()) {
        if (v.kind === 'source' && v.status === 'error' && v.error !== NO_SPEECH_MSG && transcribeProvider() !== 'none') {
          retranscribe(v);
        }
      }
      res.json(settingsView());
    } catch (err) {
      sendError(res, 400, err.code || 'invalid_settings', err.message);
    }
  });

  // 检测 Key 能不能用：各调一次"列出模型"接口（不产生费用）；失败时统一走错误翻译，避免把额度用完误报成 Key 无效
  app.post('/api/settings/check', localOnly, async (req, res) => {
    const checks = {
      DASHSCOPE_API_KEY: { url: `${process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1'}/models`, provider: '阿里百炼' },
      ARK_API_KEY: { url: `${process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3'}/models`, provider: '火山方舟' },
    };
    const result = {};
    for (const [name, { url, provider }] of Object.entries(checks)) {
      if (!process.env[name]) {
        result[name] = { ok: false, message: '未填写' };
        continue;
      }
      try {
        const r = await fetch(url, { headers: { Authorization: `Bearer ${process.env[name]}` }, signal: AbortSignal.timeout(10000) });
        if (r.ok) {
          result[name] = { ok: true, message: '可用' };
        } else {
          const { code, message } = errorFields(await r.json().catch(() => null));
          const e = explainApiError(r.status, code, message, provider);
          result[name] = { ok: false, message: e.message };
        }
      } catch {
        result[name] = { ok: false, message: '网络不通，稍后再试' };
      }
    }
    res.json({ checks: result });
  });

  // ---------- 导出成品到本机文件夹（Mac 应用） ----------
  app.post('/api/export', localOnly, (req, res) => {
    const exportDir = process.env.EXPORT_DIR;
    const srt = req.body?.kind === 'srt';
    const finalPath = path.join(EDIT_DIR, 'final.mp4');
    if (!exportDir) return sendError(res, 400, 'export_unavailable', '网页版请直接点下载');
    if (!session.final || !fs.existsSync(finalPath)) return sendError(res, 400, 'no_final', '还没有成品，先让小剪剪一条');
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    let text = null;
    if (srt) {
      try { text = finalSrt(); } catch (err) { return sendFail(res, err); }
    }
    let dest;
    let own = false; // dest 是不是这次新建的
    try {
      fs.mkdirSync(exportDir, { recursive: true });
      // 同一秒导出多次、或已经有同名文件：往后编号，绝不覆盖
      for (let n = 1; !own; n++) {
        dest = path.join(exportDir, `${srt ? '小剪字幕' : '小剪成片'}-${stamp}${n > 1 ? `-${n}` : ''}.${srt ? 'srt' : 'mp4'}`);
        try { fs.closeSync(fs.openSync(dest, 'wx')); own = true; } catch (err) { if (err.code !== 'EEXIST') throw err; }
      }
      if (srt) fs.writeFileSync(dest, text);
      else fs.copyFileSync(finalPath, dest);
      res.json({ path: dest });
    } catch {
      if (own) fs.rmSync(dest, { force: true });
      sendError(res, 500, 'export_failed', '保存失败，请检查下载文件夹是否可写');
    }
  });

  // ---------- Agent ----------
  app.post('/api/chat', async (req, res) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message) return sendError(res, 400, 'empty_message', '消息不能为空');
    if (message.length > 4000) return sendError(res, 400, 'message_too_long', '消息太长了，精简一下再发');
    if (session.busy) return sendError(res, 409, 'busy', '小剪正在干活，等它做完这一轮再发');
    if (guestDiskLow(req, res)) return;
    settleErrors(!isLocalRequest(req), (r) => r.kind === 'chat'); // 已经说了新的话，之前没成的那句不再重试
    return runChat(req, res, message);
  });

  // 失败提示上的「重试」
  app.post('/api/retry', (req, res) => {
    const guest = !isLocalRequest(req);
    const item = (guest ? session.guestChat : session.chat).find((c) => c.role === 'error' && c.retry && c.id === req.body?.id);
    if (!item) return sendError(res, 404, 'not_found', '这一条已经重试过了');
    const { kind, video, message } = item.retry;
    if (kind === 'transcribe') {
      const v = session.videos.get(video);
      if (!v) return sendError(res, 404, 'not_found', '这条素材已经不在了，请重新导入');
      if (v.status === 'transcribing') return sendError(res, 409, 'busy', '正在转写，稍等一下');
      retranscribe(v);
      return res.json({ ok: true });
    }
    if (session.busy) return sendError(res, 409, 'busy', '小剪正在干活，等它做完这一轮再试');
    if (guestDiskLow(req, res)) return;
    settleErrors(guest, (r) => r.kind === 'chat');
    return runChat(req, res, message, { again: true });
  });

  // 停止正在干的这一轮。访客只能停自己发起的
  app.post('/api/stop', (req, res) => {
    if (!isLocalRequest(req) && currentTask() && !currentTask().guest) return sendError(res, 403, 'forbidden', '演示链接里不能停止主人的任务');
    res.json({ ok: true, stopped: stopTask() });
  });

  // ---------- 文字稿页：看删了什么、恢复、手动删、改错字、重新出片 ----------
  app.get('/api/edits/:id', async (req, res) => {
    try {
      const src = sourceFor(req);
      const words = src.words;
      const { rev, doc, baseId, stash, stale } = loadDraft(src);
      const items = analyze(withFixes(words, doc.fixes), src.duration, await loudGapsOf(src));
      let base = session.videos.get(baseId);
      if (!isLocalRequest(req) && base && outside(base)) base = undefined;
      // AI 删掉的正文也列进"请核对"；用户自己删的不用再问
      const own = new Set(base?.edit?.user_cut || []);
      const aiCut = base?.edit?.source_id === src.id ? base.edit.doc.cutWords.filter((i) => !own.has(i)) : [];
      for (const r of contentCuts(words, aiCut, items)) items.push({ id: `c${r[0]}`, kind: 'content', sure: false, words: r, reason: 'AI 删掉了这段正文，请确认' });
      res.json({
        id: src.id, duration: src.duration, fps: src.fps || 30, url: src.url, width: src.width, height: src.height,
        words: words.map(({ w, s, e }) => ({ w, s, e })), words_hash: wordsHash(words),
        rev, doc, items, stash: stash.at(-1) || null, stale, base_id: baseId, base_doc: base?.edit?.source_id === src.id ? base.edit.doc : null,
        subtitle: !!recipeOf(base).subtitle, subtitle_style: recipeOf(base).subtitle?.preset || 'classic', color: !!base?.recipe?.color,
        cards: (recipeOf(base).inserts?.items || []).map((c) => ({ id: c.id, title: cardTitle(c), text: cardText(c), off: base.cards_skipped?.find((x) => x.id === c.id)?.reason, a: c.source_id === src.id ? c.word_a : null, b: c.source_id === src.id ? c.word_b : null })),
      });
    } catch (err) {
      sendFail(res, err);
    }
  });

  app.put('/api/edits/:id', (req, res) => {
    try {
      const src = sourceFor(req);
      if (req.body?.keep === true && req.body.doc && typeof req.body.doc === 'object') {
        // 重新转写过的，旧的词序号对不上了，没法再用。要明说没收下，不能让页面当成存好了
        if (req.body.words_hash !== wordsHash(src.words)) return sendError(res, 409, 'words_changed', '这个素材重新转写过，之前的修改对不上了');
        const d = keepUnsaved(src, req.body.doc, { rev: req.body.rev, prev: req.body.prev, busy: session.busy, guest: !isLocalRequest(req) });
        return res.json({ rev: d.rev, stash: d.stash.at(-1) || null });
      }
      // 正在剪的时候改稿子，剪完会被新稿盖掉，所以先不收；界面会在干完后自动补存
      if (session.busy) return sendError(res, 409, 'busy', '小剪正在干活，等它做完再改');
      if (!Number.isInteger(req.body?.rev) || !req.body.doc || typeof req.body.doc !== 'object') return sendError(res, 400, 'invalid_request', '请求内容不完整');
      const d = saveDraft(src, req.body.doc, { byUser: true, guest: !isLocalRequest(req), expectRev: req.body.rev, ...(req.body.drop_stash === true ? { stash: loadDraft(src).stash.slice(0, -1) } : {}) });
      res.json({ rev: d.rev, stash: d.stash.at(-1) || null });
    } catch (err) {
      sendFail(res, err);
    }
  });

  app.post('/api/edits/:id/render', (req, res) => {
    let src;
    try {
      src = sourceFor(req);
      if (req.body?.rev !== loadDraft(src).rev) return sendError(res, 409, 'stale_edit', '文字稿已经在别处更新过，已为你刷新到最新');
    } catch (err) {
      return sendFail(res, err);
    }
    const { subtitle, subtitle_style: style, drop_cards: drop } = req.body;
    if (style !== undefined && !Object.hasOwn(SUBTITLE_STYLES, style)) return sendError(res, 400, 'bad_style', '没有这种字幕样式');
    startJob(req, res, { hint: '当前成品没有变，可以到「文字稿」页再出一次片。', tab: 'review' }, async (onStatus) => {
      const v = await renderDraft(src, { onStatus, subtitle: typeof subtitle === 'boolean' ? subtitle : undefined, subtitleStyle: style, dropCards: Array.isArray(drop) ? drop : [] });
      const off = v.cards_skipped || [];
      const cards = off.length ? `有 ${off.length} 张动画卡片这次没放上：${[...new Set(off.map((c) => c.reason))].join('、')}。` : '';
      return `按你在文字稿页的修改重新出片了，成片 ${v.duration.toFixed(1)} 秒。${cards}不满意可以点「上一版」退回。`;
    });
  });

  // ---------- 成品：上一版 / 下一版、字幕文件 ----------
  for (const [name, step] of [['undo', -1], ['redo', 1]]) {
    app.post(`/api/versions/${name}`, (req, res) => {
      if (session.busy) return sendError(res, 409, 'busy', '小剪正在干活，等它做完这一轮再试');
      const guest = !isLocalRequest(req);
      const target = session.versions[session.versionIndex + step];
      if (guest && target && outside(session.videos.get(target.videoId))) return sendError(res, 403, 'forbidden', '演示链接里不能切换到这一版');
      try {
        res.json({ final: moveVersion(step, { guest }), versions: publicVersions() });
      } catch (err) {
        sendFail(res, err);
      }
    });
  }

  app.get('/api/subtitles.srt', (req, res) => {
    try {
      const text = finalSrt({ published: !isLocalRequest(req) });
      res.set({ 'Content-Type': 'application/x-subrip; charset=utf-8', 'Content-Disposition': 'attachment; filename="final.srt"' });
      res.send(text);
    } catch (err) {
      sendFail(res, err);
    }
  });

  // ---------- 动画：卡片上改的口播随手存下来；选好风格后开始生成 ----------
  app.put('/api/explainers/:id/draft', (req, res) => {
    const draft = draftOf(!isLocalRequest(req));
    if (!draft || draft.id !== req.params.id) return sendError(res, 404, 'not_found', '这份预览已经用过或被新的替换了');
    if (session.busy) return sendError(res, 409, 'busy', '小剪正在干活，等它做完再改');
    const list = req.body?.narrations;
    if (!Array.isArray(list) || list.length !== draft.shots.length || list.some((t) => typeof t !== 'string' || t.length > 200)) return sendError(res, 400, 'invalid_narration', '口播内容不完整');
    list.forEach((t, i) => { draft.shots[i].narration = t.trim(); }); // 清空的也照存，开始生成时会提示补上，不能悄悄用回旧稿
    if (Object.hasOwn(THEMES, req.body.theme)) draft.theme = req.body.theme;
    if (Object.hasOwn(VOICES, req.body.voice)) draft.voice = req.body.voice;
    if (Object.hasOwn(SFX_LEVELS, req.body.sfx)) draft.sfx = req.body.sfx;
    if (Object.hasOwn(BGM_OPTIONS, req.body.bgm)) draft.bgm = req.body.bgm;
    sessionChanged();
    res.json({ ok: true });
  });


  app.post('/api/explainers/:id/confirm', (req, res) => {
    const draft = draftOf(!isLocalRequest(req));
    if (!draft || draft.id !== req.params.id) return sendError(res, 404, 'not_found', '这份预览已经用过或被新的替换了');
    const { theme, voice, sfx, bgm, narrations } = req.body || {};
    if (!Object.hasOwn(THEMES, theme)) return sendError(res, 400, 'bad_theme', '请先选一种风格');
    if (voice !== undefined && !Object.hasOwn(VOICES, voice)) return sendError(res, 400, 'bad_voice', '没有这种配音音色');
    if (bgm !== undefined && !Object.hasOwn(BGM_OPTIONS, bgm)) return sendError(res, 400, 'bad_bgm', '没有这种背景音乐设置');
    if (narrations !== undefined && (!Array.isArray(narrations) || narrations.length !== draft.shots.length || narrations.some((t) => typeof t !== 'string' || !t.trim() || t.length > 200))) {
      return sendError(res, 400, 'invalid_narration', '每句口播都要有内容，且不要太长');
    }
    startJob(req, res, { hint: '选风格的卡片还在，可以再点一次开始生成。' }, async (onStatus) => {
      const { project, video } = await confirmAndRegister({ project_id: draft.id, theme, voice, sfx, bgm, narrations }, { onStatus, onVideo: commitVersion });
      noteForAgent(`用户在预览卡片上选了「${theme}」风格并生成了动画，项目 ${project.id}，当前成品是 ${video.id}（${video.duration.toFixed(1)} 秒），已定稿。`);
      const bad = project.qa.issues.map((x) => `第 ${x.shot} 个镜头${x.problems.join('、')}`);
      const failed = project.qa.checks.filter((c) => !c.ok).map((c) => c.name);
      return `动画做好了，${video.duration.toFixed(1)} 秒，${project.shots.length} 个镜头。${project.qa.passed ? '自动检查全部通过。' : `自动检查发现问题：${[...bad, ...(bad.length ? [] : failed)].join('；')}，请重点看一下。`}${soundNote(project)}想改哪一句、换哪个画面，可以去「分镜」页直接改，或者告诉我第几个镜头。`;
    });
  });

  // ---------- 动画成片分镜微调台：查看每镜内容 + 零大模型费用直接改字/换风格/换配音 ----------
  const FIELD_LABELS = {
    title: '主标题', subtitle: '副标题', tag: '角标', question: '问题', hint: '提示语',
    value: '大数字', label: '说明', note: '补充', heading: '标题',
    left_title: '左栏标题', right_title: '右栏标题', verdict: '结论',
    quote: '金句', source: '出处', word: '关键词', explain: '解释',
    unit: '单位', myth: '误区', fact: '真相', term: '名词',
    definition: '定义', example: '例子', caption: '配图说明',
    headline: '结尾标题', cta: '行动引导', handle: '账号',
  };
  const editableFieldsOf = (shot) => {
    const tpl = getTemplate(shot.template);
    if (!tpl) return [];
    return Object.entries(tpl.params)
      .filter(([, spec]) => spec.type === 'text')
      .map(([key, spec]) => ({
        key,
        label: FIELD_LABELS[key] || key,
        max: spec.max || 30,
        required: !!spec.required,
        value: shot.params?.[key] ?? '',
      }));
  };

  app.get('/api/explainer/current', (req, res) => {
    const v = session.final && session.videos.get(session.final.videoId);
    if (!v || !v.explainer || !v.snapshot) return res.json({ active: false });
    if (!isLocalRequest(req) && outside(v)) return sendError(res, 403, 'forbidden', '演示链接里不能查看这条动画的分镜');
    const p = v.snapshot;
    res.json({
      active: true,
      project_id: p.id,
      title: p.title || '动画视频',
      aspect: p.aspect || '9:16',
      theme: p.theme || 'paper',
      voice: p.voice || 'female',
      sfx: p.sfx || 'auto',
      bgm: p.bgm || 'off',
      bgm_failed: !!p.bgm_failed,
      sound_note: soundNote(p),
      duration: p.duration || v.duration,
      qa: p.qa || null,
      themes: Object.entries(THEMES).map(([id, desc]) => ({ id, name: desc.split('：')[0], desc: desc.split('：')[1] || '' })),
      shots: (p.shots || []).map((s, i) => ({
        index: i + 1,
        id: s.id || `s${i + 1}`,
        template: s.template,
        templateName: getTemplate(s.template)?.name || s.template,
        start: s.start ?? 0,
        end: s.end ?? 0,
        narration: s.narration || '',
        summary: cardTitle(s),
        fields: editableFieldsOf(s),
        issue: p.qa?.issues?.find((x) => x.shot === i + 1) || null,
      })),
    });
  });

  app.post('/api/explainer/quick-edit', (req, res) => {
    const { project_id: pid, theme, voice, sfx, bgm, shots } = req.body || {};
    if (!pid || typeof pid !== 'string') return sendError(res, 400, 'invalid_request', '缺少动画项目编号');
    try {
      loadProject(pid);
    } catch (err) {
      return sendError(res, 404, 'not_found', err.message || '找不到这个动画项目');
    }
    if (theme !== undefined && !Object.hasOwn(THEMES, theme)) return sendError(res, 400, 'bad_theme', '没有这种风格');
    if (voice !== undefined && !Object.hasOwn(VOICES, voice)) return sendError(res, 400, 'bad_voice', '没有这种配音音色');
    if (sfx !== undefined && !Object.hasOwn(SFX_LEVELS, sfx)) return sendError(res, 400, 'bad_sfx', '没有这种音效设置');
    if (bgm !== undefined && !Object.hasOwn(BGM_OPTIONS, bgm)) return sendError(res, 400, 'bad_bgm', '没有这种背景音乐设置');
    if (shots !== undefined && !Array.isArray(shots)) return sendError(res, 400, 'invalid_shots', '镜头参数格式不对');
    startJob(req, res, { hint: '当前成品没有变，可以到「分镜」页再试一次。', tab: 'storyboard' }, async (onStatus) => {
      // 页面上看到的是当前成品，就从它的内容改起；登记、定稿没成的话项目一起退回
      const cur = session.videos.get(session.final?.videoId);
      const { project, video } = await quickEditExplainer({ project_id: pid, theme, voice, sfx, bgm, shots }, {
        session, onStatus, from: cur?.explainer === pid ? cur.snapshot : undefined,
        finish: async (r) => { const v = await registerExplainerOutput(r.videoPath, r.project); commitVersion(v); return v; },
      });
      noteForAgent(`用户在「分镜」页直接微调了动画（项目 ${project.id}，主题 ${project.theme}，音色 ${project.voice}），当前成品是 ${video.id}（${video.duration.toFixed(1)} 秒），已定稿。`);
      const redrawn = project.renderedShots !== undefined && project.renderedShots < project.shots.length ? `（只重画了 ${project.renderedShots} 个改动镜头）` : '';
      return `按你在「分镜」页的修改重新出片了，成片 ${video.duration.toFixed(1)} 秒${redrawn}。${project.revoiced ? '这条动画原来是旧版配音，这次整片一起换成了新配音。' : ''}${soundNote(project)}不满意可以点「上一版」退回。`;
    });
  });

  // ---------- 实验模式（代码成片）：查看与下载可离线打开的源码 ----------
  app.get('/api/codefilm/current', (req, res) => {
    const v = session.final && session.videos.get(session.final.videoId);
    if (!v || !v.codefilm || !v.codefilmSnapshot) return res.json({ active: false });
    if (!isLocalRequest(req) && outside(v)) return sendError(res, 403, 'forbidden', '演示链接里不能查看这条动画的源码');
    const p = v.codefilmSnapshot;
    res.json({
      active: true,
      project_id: p.id,
      title: p.title || '代码成片',
      aspect: p.aspect || '9:16',
      duration: p.duration || v.duration,
      bgm: p.bgm || 'off',
      narration: p.narration || '',
      code: p.code || '',
      html: buildStandaloneHtml(p),
    });
  });

  // ---------- 重置（保留素材和文字稿，清空剪辑产物和对话） ----------
  app.post('/api/reset', localOnly, (req, res) => {
    if (session.busy) return sendError(res, 409, 'busy', '小剪正在干活，等这一轮完成后再重置');
    try {
      resetDrafts([...session.videos.values()].filter((v) => v.kind === 'source')); // 先做可能失败的这一步，失败就什么都不动
    } catch {
      return sendError(res, 500, 'reset_failed', '重置没有完成：磁盘可能满了，腾出空间再试');
    }
    dropAgents();
    session.final = null;
    session.versions = [];
    session.versionIndex = -1;
    session.agentNotes = [];
    session.explainerDraft = null;
    session.guestDraft = null;
    session.outCount = 0;
    session.chat = [];
    session.guestChat = [];
    session.older = { chat: [], guestChat: [] };
    for (const [id, v] of session.videos) {
      if (v.kind === 'output') session.videos.delete(id);
    }
    for (const dir of ['edit', 'tmp']) {
      fs.rmSync(path.join(WORKSPACE, dir), { recursive: true, force: true });
      fs.mkdirSync(path.join(WORKSPACE, dir), { recursive: true });
    }
    fs.rmSync(SESSIONS_DIR(), { recursive: true, force: true });
    sessionChanged();
    flushLibrary(); // 马上存盘，不然这时退出，重新打开又都回来了
    broadcast({ type: 'reset' });
    // 对话清空后，转写失败的素材还要有地方重试
    for (const v of session.videos.values()) if (v.kind === 'source' && v.status === 'error') transcribeFailed(v);
    broadcast(snapshot(), 'owner');
    broadcast(snapshot({ guest: true }), 'guest');
    res.json({ ok: true });
  });

  app.get('/api/state', (req, res) => res.json(snapshot({ guest: !isLocalRequest(req) })));

  app.use('/api', (req, res) => sendError(res, 404, 'not_found', '接口不存在'));
  // 兜底：任何未捕获错误都按统一结构返回，不带堆栈
  app.use((err, req, res, _next) => {
    if (err.code === 'LIMIT_FILE_SIZE') return sendError(res, 413, 'file_too_large', `单个文件太大了，最多 ${sizeText(isLocalRequest(req) ? 2 * GB : GUEST_UPLOAD.file)}`);
    if (err instanceof multer.MulterError) return sendError(res, 400, 'upload_failed', `上传失败：${err.message}`);
    sendError(res, 500, 'internal_error', '服务出错了，请重试');
  });
  return app;
}

function settingsView() {
  let model = process.env.MODEL_ID || DEFAULT_MODEL;
  return {
    ...publicSettings(),
    model,
    requiredKeys: [...new Set(['DASHSCOPE_API_KEY', requiredKeyForModel()])],
    transcribe: transcribeProvider(),
  };
}

// ---------- Agent 事件 → SSE ----------
// 主人和访客各一个，分别是 { handle, promise }
const agents = { owner: {}, guest: {} };

/** 换了 Key 或重置：丢掉现有的，下次对话按最新设置重建。正在干活的先让它干完，不然没人收尾，会一直显示忙 */
function dropAgents() {
  for (const who of ['owner', 'guest']) {
    if (session.busy) agents[who].stale = true;
    else agents[who] = {};
  }
}

async function ensureAgent(who) {
  const slot = agents[who];
  if (slot.handle) return slot.handle;
  slot.promise ||= (async () => {
    resolveModel(); // 没 Key 时在这里给出清楚的提示
    const handle = await createAgent(who);
    if (agents[who] !== slot) return ensureAgent(who); // 初始化期间换了 Key 或重置，丢弃旧实例重建
    slot.handle = handle;
    pumpEvents(handle.agent, () => agents[who] === slot);
    return handle;
  })().finally(() => { slot.promise = null; });
  return slot.promise;
}

/** 隐去「」里的原文；界面上的名称要留着，不然用户不知道该去哪里 */
export const hideQuotes = (text) => String(text || '').replace(/「(?!(?:设置|文字稿|分镜|上一版|下一版|仅使用免费额度)」)[^」]*」/g, '「…」');

const turnRetry = () => (turnMessage ? { retry: { kind: 'chat', message: turnMessage } } : {});

async function pumpEvents(agent, isCurrent) {
  try {
    for await (const envelope of agent.subscribe(['progress', 'monitor'])) {
      if (!isCurrent()) return; // 已被重置/换 Key 替换
      const ev = envelope.event;
      if (ev.channel === 'monitor') {
        // 工具报错走 progress 通道的 tool:error，这里只处理模型/系统级致命错误
        if (ev.type === 'error' && ev.severity === 'error' && ev.phase !== 'tool') {
          fail(ev.message, turnRetry());
          if (ev.phase !== 'model') endTurn(); // 模型出错后面还会跟一个 done，到那时才算结束
        }
        continue;
      }
      switch (ev.type) {
        case 'text_chunk':
          logChat({ role: 'agent', text: ev.delta });
          broadcastTurn({ type: 'text', delta: ev.delta });
          break;
        case 'tool:start':
          broadcastTurn({ type: 'tool', phase: 'start', id: ev.call.id, name: ev.call.name }); // 参数里有文字稿原文，不发给界面
          break;
        case 'tool:end':
          logChat({ role: 'tool', name: ev.call.name, phase: 'end' });
          broadcastTurn({ type: 'tool', phase: 'end', id: ev.call.id, name: ev.call.name });
          break;
        case 'tool:error':
        {
          // 报错里「」内是文字稿原文：完整的给 AI 改正用，界面和聊天记录里隐去
          const error = plainError(hideQuotes(ev.error)).slice(0, 200);
          logChat({ role: 'tool', name: ev.call.name, phase: 'error', text: error });
          broadcastTurn({ type: 'tool', phase: 'error', id: ev.call.id, name: ev.call.name, error });
          break;
        }
        case 'done': {
          const note = currentTask() && !currentTask().ctrl.signal.aborted ? unreadNote() : '';
          if (note) { logChat({ role: 'agent', text: `\n\n${note}` }); broadcastTurn({ type: 'text', delta: `\n\n${note}` }); }
          endTurn();
          break;
        }
      }
    }
  } catch (err) {
    fail(err.message, turnRetry());
    endTurn();
  }
}

// ---------- 启动恢复 ----------
async function restore() {
  const data = readLibrary();
  if (data) {
    const sources = applyLibrary(data);
    // 旧版把竖拍视频的宽高记成了没转正的，把音频的封面图当成了画面，重新量一次
    await Promise.all([...session.videos.values()].filter((v) => v.kind === 'source' && !v.isImage && (v.width > v.height || (v.width && AUDIO_EXTS.has(path.extname(v.path).toLowerCase())))).map(async (v) => {
      const info = await probe(v.path).catch(() => null);
      if (info) Object.assign(v, { width: info.width, height: info.height });
    }));
    for (const v of sources) queueTranscribe(v); // 有缓存时秒回
  }
  session.outCount = Math.max(session.outCount, lastBaseNumber());
  if (session.versions.length && !session.final) {
    const text = '上次的成品没能放好，可能是磁盘满了。版本都还在，腾出空间后重新打开小剪就会恢复。';
    if (session.chat.at(-1)?.text !== text) session.chat.push({ role: 'agent', text });
  }
  // 兼容旧版：uploads 里有、登记表里没有的文件也补登记
  const known = new Set([...session.videos.values()].map((v) => v.path));
  const files = fs.readdirSync(UPLOAD_DIR).filter((f) => !f.endsWith('.words.json') && !f.startsWith('.')).sort();
  for (const f of files) {
    const filePath = path.join(UPLOAD_DIR, f);
    if (known.has(filePath)) continue;
    try {
      await registerSource(filePath, { origin: 'upload', name: f.replace(/^\d+_/, '') });
    } catch {
      // 不是可解析的媒体文件，跳过
    }
  }
  if (session.videos.size) console.log(`已恢复 ${session.videos.size} 个素材/产物`);
}

let started = null;
let httpServer = null;

/** 关闭服务（测试用） */
export function stopServer() {
  if (!httpServer) {
    started = null;
    return Promise.resolve();
  }
  const srv = httpServer;
  httpServer = null;
  started = null;
  for (const res of session.sseClients) res.end();
  const done = new Promise((resolve) => srv.close(() => resolve()));
  srv.closeAllConnections();
  return done;
}

/** 启动服务，返回实际端口。port 传 0 表示随机空闲端口；默认仅监听本机 127.0.0.1 避免暴露给局域网 */
export function startServer({ port = Number(process.env.PORT || 3210), host = '127.0.0.1' } = {}) {
  if (started) return started;
  started = (async () => {
    // 没有通行证就分不清主人和访客：拿到链接的人会看到主人的一切
    if (process.env.XIAOJIAN_SHARE_PORT && !process.env.XIAOJIAN_LOCAL_TOKEN) throw new Error('网页版不能用来分享，请用 ./share-demo.sh 打开 Mac 版小剪的演示模式');
    loadSettingsIntoEnv();
    for (const d of [UPLOAD_DIR, EDIT_DIR, path.join(WORKSPACE, 'tmp'), path.join(WORKSPACE, 'cache')]) {
      fs.mkdirSync(d, { recursive: true });
    }
    scrubSavedKeys(SESSIONS_DIR());
    await restore();
    onSessionChange(scheduleSave);
    flushLibrary(); // 磁盘满时也要能打开
    const app = buildApp();
    return new Promise((resolve, reject) => {
      const server = app.listen(port, host, () => resolve(server.address().port));
      httpServer = server;
      server.on('error', reject);
    });
  })();
  return started;
}

// 直接 node server/index.js 运行时（网页版）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = await startServer();
  const model = process.env.MODEL_ID || DEFAULT_MODEL;
  console.log(`小剪已启动: http://localhost:${port}`);
  console.log(`模型: ${model}  |  转写: ${transcribeProvider()}`);
}
