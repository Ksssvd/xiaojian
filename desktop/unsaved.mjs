// 没确认存好的文字稿修改：按素材各记一个文件，放在应用的数据文件夹里。
// 位置固定，不像网页自带的存储那样跟着每次不同的端口走。读不出来、对不上的只挪到旁边，从不删除。
import fs from 'node:fs';
import path from 'node:path';

export function registerUnsaved(ipcMain, dirOf, log = () => {}) {
  const fileOf = (id) => path.join(dirOf(), `${id}.json`);
  const okId = (id) => /^s\d+$/.test(id);
  const read = (file) => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } };
  const attempt = (fn) => { try { fn(); return true; } catch (err) { log('没存好的修改没能记下来', err.message); return false; } };

  // text 为 null：已经存好，划掉
  ipcMain.handle('keep-unsaved', (e, id, text) => okId(id) && attempt(() => {
    const file = fileOf(id);
    if (typeof text !== 'string') return fs.rmSync(file, { force: true });
    if (read(file) === text) return undefined; // 已经记着同样的一份，文件夹写不进去也不要紧
    fs.mkdirSync(dirOf(), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, text);
    return fs.renameSync(`${file}.tmp`, file);
  }));
  ipcMain.handle('set-aside-unsaved', (e, id, text) => okId(id) && attempt(() => {
    const aside = path.join(dirOf(), `${id}.${Date.now()}.aside`);
    if (fs.existsSync(fileOf(id))) return fs.renameSync(fileOf(id), aside);
    fs.mkdirSync(dirOf(), { recursive: true });
    return fs.writeFileSync(aside, String(text));
  }));
  ipcMain.on('unsaved-all', (e) => {
    const kept = {};
    try {
      for (const f of fs.readdirSync(dirOf())) if (/^s\d+\.json$/.test(f)) kept[f.slice(0, -5)] = read(path.join(dirOf(), f)) ?? '';
    } catch { /* 还没有记过 */ }
    e.returnValue = kept;
  });
}
