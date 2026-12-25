// 演示分享模式：从链接进来的访客没有本机通行证，不能碰设置 / 本机文件 / 导出
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-share-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.XIAOJIAN_LOCAL_TOKEN = 'tok-123';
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
