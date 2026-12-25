// 验收专用入口：启动真正的小剪，但数据和「下载」都换到临时目录；Key 只读进内存，不复制、不打印。
// 设了 VERIFY_WEB_URL 时不启动小剪，只当一个普通浏览器打开网页版。
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { VERIFY_DIR, VERIFY_WEB_URL } = process.env;
const downloads = path.join(VERIFY_DIR, 'downloads');
fs.mkdirSync(downloads, { recursive: true });
app.setPath('downloads', downloads);

if (VERIFY_WEB_URL) {
  app.setPath('userData', path.join(VERIFY_DIR, 'browser'));
  app.whenReady().then(() => {
    session.defaultSession.on('will-download', (e, item) => item.setSavePath(path.join(downloads, `web-${Date.now()}-${item.getFilename()}`)));
    new BrowserWindow({ width: 1360, height: 860 }).loadURL(VERIFY_WEB_URL);
  });
} else {
  if (!process.env.DASHSCOPE_API_KEY) {
    const file = path.join(os.homedir(), 'Library/Application Support/小剪/config.json');
    const key = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf-8')).keys?.DASHSCOPE_API_KEY;
    if (key) process.env.DASHSCOPE_API_KEY = key;
  }
  shell.showItemInFolder = () => {}; // 导出后不弹访达，免得打扰用户
  // 「修改还没存好」的弹窗是系统窗口，脚本点不到：记下弹了什么，按约定的顺序替用户选
  if (process.env.VERIFY_DIALOG) {
    const picks = process.env.VERIFY_DIALOG.split(',').map(Number);
    dialog.showMessageBox = async (win, o) => { fs.appendFileSync(path.join(VERIFY_DIR, '弹窗.log'), `${o.message}｜${o.buttons.join('/')}\n`); return { response: picks.shift() ?? 1 }; };
  }
  await import('../../../desktop/main.mjs');
}
