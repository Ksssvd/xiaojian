// 上传进度文字：从 web/app.js 里取出真实代码来跑
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const code = fs.readFileSync(path.join(import.meta.dirname, '..', 'web', 'app.js'), 'utf-8');
const part = (from, to) => code.slice(code.indexOf(from), code.indexOf(to));

test('同时传两批：第一批传完、第二批还没有进度时，不能显示全部传完', () => {
  const ctx = vm.createContext({ FormData, Date, renderSources() {}, toast() {}, errMsg() {}, fileInput: {}, request: () => new Promise(() => {}) });
  vm.runInContext(`${part('let uploading = 0;', 'function renderSources()')}\n${part('async function uploadFiles(', '// ---------- 发送 ----------')}\nObject.assign(globalThis, { uploads, uploadText, uploadFiles });`, ctx);
  ctx.uploadFiles([new File([new Uint8Array(1000)], 'a.mp4')]);
  const first = [...ctx.uploads.values()][0];
  Object.assign(first, { got: 1200, total: 1200 }); // 小剪报来的进度（含格式开销）
  assert.equal(ctx.uploadText(), '传完了，正在处理…');
  ctx.uploadFiles([new File([new Uint8Array(3000)], 'b.mp4')]);
  assert.match(ctx.uploadText(), /^已传 28%/);
});
