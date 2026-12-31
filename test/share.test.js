// 演示分享模式：从链接进来的访客没有本机通行证，不能碰设置 / 本机文件 / 导出
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-share-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.XIAOJIAN_LOCAL_TOKEN = 'tok-123';
process.env.XIAOJIAN_SHARE_PORT = '3999'; // 正在演示，才有访客
process.env.DASHSCOPE_API_KEY = 'sk-secret-should-never-leak-1234';

const { startServer, stopServer, isLocalRequest } = await import('../server/index.js');
const port = await startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${port}`;
after(() => stopServer());
const local = { 'x-xiaojian-local': 'tok-123', 'content-type': 'application/json' };
const visitor = { 'content-type': 'application/json' };

test('通行证判断：有通行证才算本机；没设置通行证（网页版）一律放行', () => {
  const req = (h) => ({ get: (k) => h[k.toLowerCase()] });
  assert.equal(isLocalRequest(req({ 'x-xiaojian-local': 'tok-123' })), true);
  assert.equal(isLocalRequest(req({ 'x-xiaojian-local': 'wrong' })), false);
  assert.equal(isLocalRequest(req({})), false);
  const saved = process.env.XIAOJIAN_LOCAL_TOKEN;
  delete process.env.XIAOJIAN_LOCAL_TOKEN;
  assert.equal(isLocalRequest(req({})), true);
  process.env.XIAOJIAN_LOCAL_TOKEN = saved;
});

test('访客：设置、检测 Key、导入本机文件、预览本机文件、导出 全部 403，响应里没有 Key', async () => {
  const calls = [
    ['GET', '/api/settings'], ['POST', '/api/settings', { DASHSCOPE_API_KEY: 'sk-evil' }], ['POST', '/api/settings/check'],
    ['POST', '/api/import', { paths: ['/etc/hosts'] }], ['GET', '/api/media/s1'], ['POST', '/api/export'],
  ];
  for (const [method, url, body] of calls) {
    const r = await fetch(base + url, { method, headers: visitor, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    assert.equal(r.status, 403, `${method} ${url}`);
    assert.equal(JSON.parse(text).error.code, 'forbidden');
    assert.ok(!text.includes('sk-secret'));
  }
  assert.equal(process.env.DASHSCOPE_API_KEY, 'sk-secret-should-never-leak-1234'); // 访客改 Key 没生效
});

test('Mac 窗口（带通行证）：设置照常可用，且只返回脱敏后的 Key', async () => {
  const r = await fetch(base + '/api/settings', { headers: local });
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.ok(!text.includes('sk-secret-should-never-leak-1234'));
  assert.equal(JSON.parse(text).keys.DASHSCOPE_API_KEY.set, true);
});

test('访客：状态、事件流、上传接口照常可用；工作区内部文件不对外', async () => {
  assert.equal((await fetch(base + '/api/state')).status, 200);
  assert.equal((await fetch(base + '/')).status, 200);
  const fd = new FormData();
  fd.append('files', new Blob(['not a video']), 'x.mp4');
  const up = await fetch(base + '/api/upload', { method: 'POST', body: fd });
  assert.equal(up.status, 400); // 能走到上传逻辑（假视频被正常拒绝），不是 403
  assert.equal((await fetch(base + '/files/library.json')).status, 404);
  assert.equal((await fetch(base + '/files/cache/x.words.json')).status, 404);
});

test('在线播放：访客拿到小画面版，下载（?full）和主人都是原片', async () => {
  const { ffmpegPath, probe } = await import('../server/media.js');
  const file = path.join(TMP, 'big.mp4');
  const made = spawnSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30:d=4', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
  assert.equal(made.status, 0);
  const uploads = path.join(process.env.CLIP_WORKSPACE, 'uploads');
  fs.copyFileSync(file, path.join(uploads, '1_横 屏.mp4'));
  const url = `${base}/files/uploads/${encodeURIComponent('1_横 屏.mp4')}`;
  const [a, b] = await Promise.all([fetch(url), fetch(url)]); // 同时要两次也只做一份
  const light = Buffer.from(await a.arrayBuffer());
  assert.equal(a.status, 200);
  assert.ok(light.equals(Buffer.from(await b.arrayBuffer())));
  const out = path.join(TMP, 'light.mp4');
  fs.writeFileSync(out, light);
  const info = await probe(out);
  assert.deepEqual([info.width, info.height, info.hasAudio], [540, 960, true]);
  assert.ok(Math.abs(info.duration - 4) < 0.2);
  assert.ok((light.length * 8) / info.duration < 800_000, `${light.length} 字节`);
  assert.equal((await fetch(url, { headers: { range: 'bytes=0-99' } })).status, 206); // 能拖动进度
  const size = fs.statSync(file).size;
  assert.equal((await (await fetch(`${url}?full=1`)).arrayBuffer()).byteLength, size);
  assert.equal((await (await fetch(url, { headers: local })).arrayBuffer()).byteLength, size);
  fs.writeFileSync(path.join(uploads, '2_坏.mp4'), 'not a video'); // 做不出来就给原文件，不报错也不卡住
  assert.equal(await (await fetch(`${base}/files/uploads/${encodeURIComponent('2_坏.mp4')}`)).text(), 'not a video');
  assert.equal((await fetch(`${base}/files/uploads/..%2flibrary.mp4`)).status, 404);
});

test('访客上传：按实际收到的多少报进度，只发给访客', async () => {
  const ctrl = new AbortController();
  const seen = { guest: '', owner: '' };
  const listen = async (who, headers) => {
    const r = await fetch(`${base}/api/events`, { headers, signal: ctrl.signal });
    (async () => { for await (const c of r.body) seen[who] += Buffer.from(c).toString(); })().catch(() => {});
  };
  await Promise.all([listen('guest', {}), listen('owner', local)]);
  const size = 200_000;
  await new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/upload?id=abc`, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': size } }, (r) => { r.resume(); r.on('end', resolve); });
    req.on('error', reject);
    const head = '--x\r\nContent-Disposition: form-data; name="files"; filename="a.mp4"\r\n\r\n';
    const body = Buffer.concat([Buffer.from(head), Buffer.alloc(size - head.length - 9), Buffer.from('\r\n--x--\r\n')]);
    req.write(body.subarray(0, size / 2));
    setTimeout(() => req.end(body.subarray(size / 2)), 1500);
  });
  ctrl.abort();
  const events = seen.guest.split('\n').filter((l) => l.includes('upload_progress')).map((l) => JSON.parse(l.slice(6)));
  assert.ok(events.length >= 1);
  assert.equal(events[0].id, 'abc');
  assert.equal(events[0].total, size);
  assert.ok(events[0].got >= size * 0.45 && events[0].got <= size * 0.55, `${events[0].got}`);
  assert.ok(!seen.owner.includes('upload_progress'));
});

test('检测 Key：403 免费额度用完时准确提示额度问题，不再误报 Key 无效', async () => {
  const { QUOTA_MSG } = await import('../server/apiErrors.js');
  const mock = http.createServer((_req, res) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'AllocationQuota.FreeTierOnly', message: 'Free quota exhausted' } }));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const savedBase = process.env.DASHSCOPE_BASE_URL;
  process.env.DASHSCOPE_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
  try {
    const r = await fetch(base + '/api/settings/check', { method: 'POST', headers: local });
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.checks.DASHSCOPE_API_KEY.ok, false);
    assert.equal(data.checks.DASHSCOPE_API_KEY.message, QUOTA_MSG);
  } finally {
    if (savedBase === undefined) delete process.env.DASHSCOPE_BASE_URL;
    else process.env.DASHSCOPE_BASE_URL = savedBase;
    mock.close();
  }
});
