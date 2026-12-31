// 小剪 Mac 应用主进程：在本进程里启动现有 Node 服务（只监听本机），再用窗口打开它。
import { app, BrowserWindow, ipcMain, shell, dialog, session } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerUnsaved } from './unsaved.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCK_ICON = path.join(HERE, '..', 'web', 'dock-icon.png');

// 开发测试用：指定单独的数据目录，避免动到真实用户的数据（正常使用不设置）
if (process.env.XIAOJIAN_USER_DATA) app.setPath('userData', process.env.XIAOJIAN_USER_DATA);

if (!app.requestSingleInstanceLock()) app.quit();

// 启动日志：用户遇到问题时，把这个文件发过来就能排查（不记录 Key）
function log(...args) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'main.log'), `[${new Date().toISOString()}] ${args.join(' ')}\n`);
  } catch {
    // 日志写不了不影响使用
  }
}
process.on('uncaughtException', (err) => log('uncaughtException', err.stack || err.message));
process.on('unhandledRejection', (err) => log('unhandledRejection', err?.stack || String(err)));

let win = null;
let serverPort = null;
let importPaths = null;
const pendingOpen = []; // 应用还没准备好时拖到 Dock 图标上的文件

// 工作区、设置文件、导出目录都放在用户自己的目录里（应用本身是只读的）
function prepareEnv() {
  const userData = app.getPath('userData');
  process.env.CLIP_WORKSPACE = path.join(userData, 'workspace');
  process.env.CLIP_CONFIG = path.join(userData, 'config.json');
  process.env.EXPORT_DIR = app.getPath('downloads');
  // Mac 应用默认模型：阿里百炼（转写 + 剪辑一把 Key）
  process.env.MODEL_ID = process.env.XIAOJIAN_MODEL_ID || 'bailian:deepseek-v4.1-flash';
  // 不读开发机的 .env 和 Homebrew ffmpeg，统一用应用自带的
  delete process.env.FFMPEG;
  delete process.env.FFPROBE;
  // 本机通行证：每次启动随机生成，只加在应用自己的窗口发出的请求上（见 server/index.js 的 localOnly）
  process.env.XIAOJIAN_LOCAL_TOKEN = crypto.randomBytes(24).toString('hex');
}

// 分享模式（临时演示）：用固定端口，方便 cpolar 把它变成公网链接；平时不设置，用随机端口
function sharePort() {
  const p = Number(process.env.XIAOJIAN_SHARE_PORT);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : 0;
}

/** 应用自己（主窗口 + 动画渲染窗口）发往内置服务的请求，都带上本机通行证 */
function attachLocalToken() {
  const filter = { urls: [`http://127.0.0.1:${serverPort}/*`] };
  session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    details.requestHeaders['X-Xiaojian-Local'] = process.env.XIAOJIAN_LOCAL_TOKEN;
    callback({ requestHeaders: details.requestHeaders });
  });
}

async function startBackend() {
  const server = await import(pathToFileURL(path.join(HERE, '..', 'server', 'index.js')).href);
  importPaths = server.importPaths;
  serverPort = await server.startServer({ port: sharePort(), host: '127.0.0.1' }).catch((err) => {
    if (err.code === 'EADDRINUSE') throw new Error(`端口 ${sharePort()} 被占用了：可能已经开着一个演示，或者网页版小剪（npm start）还在运行，先关掉再试`);
    throw err;
  });
  attachLocalToken();
  // 动画视频的逐帧渲染器（用 Electron 自带的浏览器画帧）
  const { setFrameRenderer } = await import(pathToFileURL(path.join(HERE, '..', 'server', 'explainer', 'render.js')).href);
  const { ffmpegPath } = await import(pathToFileURL(path.join(HERE, '..', 'server', 'media.js')).href);
  const { createFrameRenderer } = await import(pathToFileURL(path.join(HERE, 'frame-renderer.mjs')).href);
  setFrameRenderer(createFrameRenderer(() => `http://127.0.0.1:${serverPort}`, ffmpegPath));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: '小剪',
    icon: DOCK_ICON,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 16 },
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadURL(`http://127.0.0.1:${serverPort}/`);
  // 页面里的外链一律交给系统浏览器，应用窗口只显示小剪自己
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`http://127.0.0.1:${serverPort}/`)) e.preventDefault();
  });
  // 文字稿上刚改的先存好再关。没存上（包括页面一直没回应）就问用户，不悄悄丢，也不拦着不让关
  let closing = false;
  let sure = false;
  win.on('close', async (e) => {
    if (sure || !win) return;
    e.preventDefault();
    if (closing) return;
    closing = true;
    const page = win;
    const safe = () => Promise.race([
      page.webContents.executeJavaScript('window.xj?.saveBeforeClose ? window.xj.saveBeforeClose() : true'),
      new Promise((r) => { setTimeout(r, 6000, false); }),
    ]).catch(() => false);
    while (!(await safe())) {
      if (page.isDestroyed()) return;
      log('关窗口前没存上修改');
      const { response } = await dialog.showMessageBox(page, {
        type: 'warning',
        message: '文字稿上刚才的修改还没存好',
        detail: '可能是磁盘满了，或者小剪一时没反应。腾出一些空间后点「重试」；现在关闭，没存好的修改会丢失。',
        buttons: ['重试', '仍然关闭'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response === 1) return page.destroy(); // 页面卡死时 close 关不掉
    }
    sure = true;
    if (!page.isDestroyed()) page.close();
  });
  // 主窗口关了就退出（渲染动画用的隐藏窗口不应让应用留在后台）
  win.on('closed', () => {
    win = null;
    app.quit();
  });
}

async function openFiles(paths) {
  if (!importPaths) return pendingOpen.push(...paths);
  const { skipped } = await importPaths(paths).catch((err) => ({ skipped: [{ name: '', reason: err.message }] }));
  if (skipped.length && win) {
    dialog.showMessageBox(win, { type: 'info', message: '有文件没导入', detail: skipped.map((s) => (s.name ? `${s.name}：${s.reason}` : s.reason)).join('\n') });
  }
}

// 把视频拖到 Dock 图标上 / 用「打开方式」选小剪
app.on('open-file', (e, file) => {
  e.preventDefault();
  openFiles([file]);
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

ipcMain.handle('reveal', (e, p) => {
  // 只允许在访达里显示导出目录里的文件
  if (typeof p === 'string' && path.resolve(p).startsWith(process.env.EXPORT_DIR + path.sep)) shell.showItemInFolder(p);
});
registerUnsaved(ipcMain, () => path.join(app.getPath('userData'), 'unsaved'), log);
ipcMain.handle('open-external', (e, url) => {
  if (typeof url === 'string' && /^https:\/\//.test(url)) shell.openExternal(url);
});

app.whenReady().then(async () => {
  if (!app.isPackaged && process.platform === 'darwin' && app.dock && fs.existsSync(DOCK_ICON)) {
    app.dock.setIcon(DOCK_ICON);
  }
  prepareEnv();
  try {
    log('启动服务…');
    await startBackend();
    log('服务已启动，端口', serverPort, sharePort() ? '（分享模式）' : '');
  } catch (err) {
    log('启动失败', err.stack || err.message);
    dialog.showErrorBox('小剪启动失败', err.message);
    app.quit();
    return;
  }
  createWindow();
  if (pendingOpen.length) openFiles(pendingOpen.splice(0));
  app.on('activate', () => {
    if (!win) createWindow();
  });
});

app.on('window-all-closed', () => app.quit());
