// 三模型对抗式审查（Opus 5.5 + Astra 3 + Gemini Neon）修复项回归测试
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-adv-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.XIAOJIAN_LOCAL_TOKEN = 'adv-tok';
process.env.XIAOJIAN_SHARE_PORT = '3999'; // 正在演示，才有访客
process.env.DASHSCOPE_API_KEY = 'sk-adv-dummy-key-1234';

const { validateCustomFilter } = await import('../server/media.js');
const { defaultCacheFile, transcribe } = await import('../server/transcribe.js');
const { synthesizeAll } = await import('../server/explainer/tts.js');
const { renderSubs } = await import('../server/subs.js');
const { saveSettings, readConfig } = await import('../server/settings.js');
const { explainApiError } = await import('../server/apiErrors.js');
const { numbersIn } = await import('../server/explainer/validate.js');
const { createExplainer } = await import('../server/explainer/pipeline.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const { composeClipMap } = await import('../server/tools.js');
const { captionChunks } = await import('../web/explainer/kit.js');
const { session } = await import('../server/state.js');
const { startServer, stopServer } = await import('../server/index.js');

const port = await startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${port}`;
after(() => stopServer());

test('P0 修复：custom_filter 白名单拦截 drawtext/movie/metadata 等文件读写滤镜', () => {
  assert.equal(validateCustomFilter('eq=contrast=1.1:brightness=0.02'), 'eq=contrast=1.1:brightness=0.02');
  assert.equal(validateCustomFilter('hue=s=0,eq=contrast=1.2'), 'hue=s=0,eq=contrast=1.2');
  assert.throws(() => validateCustomFilter('drawtext=textfile=/etc/passwd'), /不允许/);
  assert.throws(() => validateCustomFilter('metadata=mode=print:file=/tmp/x'), /不允许/);
  assert.throws(() => validateCustomFilter('movie=/etc/passwd'), /不允许/);
  assert.throws(() => validateCustomFilter('curves=plot=.env'), /不允许/);
  assert.throws(() => validateCustomFilter('curves=preset=none:plot=package.json'), /不允许/);
  assert.throws(() => validateCustomFilter('eq=contrast=1;drawtext=text=hi'), /不允许/);
});

test('P0 修复：上传素材的转写缓存必须落入非公开 cache 目录，且 /files/uploads 禁止访问 .json', async () => {
  const upDir = path.join(process.env.CLIP_WORKSPACE, 'uploads');
  fs.mkdirSync(upDir, { recursive: true });
  const fakeVideo = path.join(upDir, '123_demo.mp4');
  fs.writeFileSync(fakeVideo, 'x');
  const cachePath = defaultCacheFile(fakeVideo);
  assert.ok(cachePath.startsWith(path.join(process.env.CLIP_WORKSPACE, 'cache') + path.sep), `缓存不得落入 uploads: ${cachePath}`);

  fs.writeFileSync(path.join(upDir, 'leak.words.json'), '{"words":[]}');
  assert.equal((await fetch(`${base}/files/uploads/leak.words.json`)).status, 404);
  assert.equal((await fetch(`${base}/files/uploads/leak.words%2ejson`)).status, 404);
  assert.equal((await fetch(`${base}/files/uploads/leak.words.%6Ason`)).status, 404);

  // 升级兼容：uploads 里遗留的旧缓存会被自动迁移进 cache 目录，免重复计费
  const legacyMedia = path.join(upDir, '999_legacy.mp4');
  fs.writeFileSync(legacyMedia, 'fake');
  fs.writeFileSync(`${legacyMedia}.words.json`, JSON.stringify({ language: 'zh', duration: 1, words: [{ w: '好', s: 0, e: 0.5 }] }));
  const migrated = await transcribe(legacyMedia);
  assert.equal(migrated.words[0].w, '好');
  assert.equal(fs.existsSync(`${legacyMedia}.words.json`), false);
  assert.equal(fs.existsSync(defaultCacheFile(legacyMedia)), true);
});

test('P1 修复：跨站 POST（Origin 与 Host 不一致）返回 403，忙碌时 /api/reset 返回 409', async () => {
  const csrf = await fetch(`${base}/api/reset`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(csrf.status, 403);
  assert.equal((await csrf.json()).error.code, 'forbidden_origin');

  session.busy = true;
  try {
    assert.equal((await fetch(`${base}/api/reset`, { method: 'POST' })).status, 403); // 访客不能清空主人的成片
    const busyReset = await fetch(`${base}/api/reset`, { method: 'POST', headers: { 'x-xiaojian-local': process.env.XIAOJIAN_LOCAL_TOKEN } });
    assert.equal(busyReset.status, 409);
    assert.equal((await busyReset.json()).error.code, 'busy');
  } finally {
    session.busy = false;
  }
});

test('P1 修复：/api/upload 拦截非媒体扩展名并清理全部未登记文件，不留孤儿', async () => {
  const upDir = path.join(process.env.CLIP_WORKSPACE, 'uploads');
  const before = new Set(fs.readdirSync(upDir));
  const fd = new FormData();
  fd.append('files', new Blob(['<html><script>alert(1)</script></html>']), 'evil.html');
  fd.append('files', new Blob(['fake']), 'second.mp4');
  const r = await fetch(`${base}/api/upload`, { method: 'POST', body: fd });
  assert.equal(r.status, 400);
  const afterFiles = fs.readdirSync(upDir).filter((f) => !before.has(f));
  assert.deepEqual(afterFiles, [], `上传失败留下孤儿文件: ${afterFiles.join(', ')}`);
});

test('P1 修复：无渲染器（纯网页版）调用 createExplainer 立即报错，不提前花钱写稿配音', async () => {
  setFrameRenderer(null);
  await assert.rejects(() => createExplainer({ brief: '测试' }, { session }), /Mac 应用/);
});

test('P1 修复：二次剪辑映射展平回原始素材，保证二次剪辑后字幕仍能对齐', () => {
  const videos = new Map([
    ['s1', { id: 's1', kind: 'source', duration: 20 }],
    ['v1', { id: 'v1', kind: 'output', duration: 8, map: [
      { source_id: 's1', start: 2, end: 6, out_start: 0 },
      { source_id: 's1', start: 10, end: 14, out_start: 4 },
    ] }],
  ]);
  const flat = composeClipMap([{ source_id: 'v1', start: 3, end: 6 }], (id) => videos.get(id));
  assert.deepEqual(flat, [
    { source_id: 's1', start: 5, end: 6, out_start: 0 },
    { source_id: 's1', start: 10, end: 12, out_start: 1 },
  ]);
});

test('P1 修复：快速口播逐字字幕不再累计顺延漂移超过视频总时长', async () => {
  const words = Array.from({ length: 10 }, (_, i) => ({ w: `字`, s: i * 0.1, e: (i + 1) * 0.1 }));
  const r = await renderSubs({
    words,
    segments: [{ start: 0, end: 1, out_start: 0 }],
    duration: 1,
    video_w: 320,
    video_h: 180,
    out_dir: path.join(TMP, 'fast_subs'),
    style: { max_chars: 1 },
  });
  const text = fs.readFileSync(r.ffconcat, 'utf-8');
  const durs = [...text.matchAll(/^duration ([\d.]+)$/gm)].map((m) => Number(m[1]));
  // 去掉末条 0.1s 兼容占位，总时长应贴合 1.0s（而非漂移到 2.1s）
  const sum = durs.slice(0, -1).reduce((a, b) => a + b, 0);
  assert.ok(sum <= 1.05, `字幕时间轴严重漂移: ${sum.toFixed(3)}s`);
});

test('P1/P2 修复：动画字幕不拆小数、中文年份正确解析为 2026、设置校验原子生效、供应商报错不张冠李戴', async () => {
  // 字幕不拆 3.5%
  const chunks = captionChunks('增长3.5%。', 15);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].text, '增长3.5%');

  // 中文年份二〇二六 → 2026，不再误解成 6
  const nums = numbersIn('二〇二六年计划');
  assert.ok(nums.has('2026'));
  assert.ok(!nums.has('6'));

  // 保存设置遇到非法字段时原子失败，不污染内存里其他合法字段
  const prevDash = process.env.DASHSCOPE_API_KEY;
  assert.throws(() => saveSettings({ DASHSCOPE_API_KEY: 'sk-good-new-key', ARK_API_KEY: 'bad key with space' }), /格式不对/);
  assert.equal(process.env.DASHSCOPE_API_KEY, prevDash);
  assert.equal(readConfig().keys.DASHSCOPE_API_KEY, undefined);

  // 火山方舟报错不再提示阿里百炼
  const arkErr = explainApiError(401, 'InvalidApiKey', '', '火山方舟');
  assert.match(arkErr.message, /火山方舟/);
  assert.doesNotMatch(arkErr.message, /阿里百炼/);

  // 预取消的配音批次明确抛错，不返回稀疏空数组
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => synthesizeAll([{ text: '你好', outPath: path.join(TMP, 'aborted.wav') }], { signal: ac.signal }), /取消/);
});

test('二轮复核修复：非分享模式下拦截非本机 Host（防 DNS 重绑定）', async () => {
  const http = await import('node:http');
  delete process.env.XIAOJIAN_SHARE_PORT;
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/state', headers: { 'x-xiaojian-local': process.env.XIAOJIAN_LOCAL_TOKEN, Host: 'evil.rebind.example' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  process.env.XIAOJIAN_SHARE_PORT = '3999';
  assert.equal(status, 403);
});
