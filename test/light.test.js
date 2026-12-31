// 演示链接访客在线看的小画面版：不重复做、不占满电脑、不串片
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-light-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.XIAOJIAN_LOCAL_TOKEN = 'tok-123';
process.env.XIAOJIAN_SHARE_PORT = '3999'; // 正在演示，才有访客
const { startServer, stopServer, GUEST_UPLOAD } = await import('../server/index.js');
const { LIGHT = {} } = await import('../server/light.js').catch(() => ({}));
const { session } = await import('../server/state.js');
const { registerOutput, commitVersion, moveVersion } = await import('../server/editor.js');
const { ffmpegPath, probe } = await import('../server/media.js');
const base = `http://127.0.0.1:${await startServer({ port: 0, host: '127.0.0.1' })}`;
after(async () => { await stopServer(); fs.rmSync(TMP, { recursive: true, force: true }); });

const UPLOADS = path.join(process.env.CLIP_WORKSPACE, 'uploads');
const EDIT = path.join(process.env.CLIP_WORKSPACE, 'edit');
const CACHE = path.join(process.env.CLIP_WORKSPACE, 'cache', 'light');
const cached = () => (fs.existsSync(CACHE) ? fs.readdirSync(CACHE) : []);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const make = (file, sec, size = '640x360') => {
  assert.equal(spawnSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=${sec}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]).status, 0);
  return file;
};
const sample = make(path.join(TMP, 'sample.mp4'), 1);
const slow = make(path.join(TMP, 'slow.mp4'), 40, '1920x1080'); // 要转好一会儿，用来占住队伍
const get = async (url, opt) => { const r = await fetch(base + url, opt); return { status: r.status, body: Buffer.from(await r.arrayBuffer()), cache: r.headers.get('cache-control') }; };
const upload = (name, from = sample) => { fs.copyFileSync(from, path.join(UPLOADS, name)); return `/files/uploads/${encodeURIComponent(name)}`; };
const normal = { ...LIGHT };
const spare = GUEST_UPLOAD.spare;
beforeEach(() => { Object.assign(LIGHT, normal); GUEST_UPLOAD.spare = Math.min(spare, 1); fs.rmSync(CACHE, { recursive: true, force: true }); });

test('同一个文件换大小写、换编码、换等价写法来要，只做一份', async (t) => {
  upload('1_Café_口播.mp4');
  if (!fs.existsSync(path.join(UPLOADS, '1_CAFÉ_口播.MP4'))) return t.skip('这块磁盘区分大小写');
  const names = ['1_Café_口播.mp4', '1_CAFÉ_口播.MP4', '1_café_口播.mP4', '1_Café_口播.mp4'.normalize('NFD')];
  const urls = [...names.map(encodeURIComponent), encodeURIComponent(names[0]).replace('1_', '%31%5F')];
  const got = await Promise.all(urls.map((u) => get(`/files/uploads/${u}`)));
  for (const r of got) { assert.equal(r.status, 200); assert.ok(r.body.equals(got[0].body)); }
  assert.equal(cached().length, 1, cached().join());
});

test('排队有上限：排不上的直接给原片', async () => {
  LIGHT.queue = 2;
  const urls = Array.from({ length: 6 }, (_, i) => upload(`2_${i}.mp4`));
  const got = await Promise.all(urls.map((u) => get(u)));
  const original = fs.readFileSync(sample);
  assert.equal(got.filter((r) => r.body.equals(original)).length, 4);
  assert.equal(cached().length, 2);
});

test('单次耗时有上限：超时就停下、不留半成品、给原片，也不会每次来都重做', async () => {
  LIGHT.ms = 150;
  const url = upload('3_慢.mp4', slow);
  assert.equal((await get(url)).body.length, fs.statSync(slow).size);
  assert.deepEqual(cached(), []);
  LIGHT.ms = normal.ms;
  assert.equal((await get(url)).body.length, fs.statSync(slow).size);
  assert.deepEqual(cached(), []);
});

test('缓存总量有上限：满了先删最久没用的；大到放不下的不留', async () => {
  const size = (await get(upload('4_0.mp4'))).body.length;
  LIGHT.each = Math.ceil(size * 1.5);
  LIGHT.total = Math.ceil(size * 3.2);
  for (let i = 1; i < 6; i++) {
    await get(upload(`4_${i}.mp4`));
    const used = cached().reduce((n, f) => n + fs.statSync(path.join(CACHE, f)).size, 0);
    assert.ok(used <= LIGHT.total, `${used} > ${LIGHT.total}`);
  }
  assert.ok(cached().length >= 1);
  LIGHT.each = Math.floor(size / 2);
  const before = cached().length;
  assert.ok((await get(upload('4_大.mp4'))).body.equals(fs.readFileSync(sample)));
  assert.ok(cached().length <= before);
});

test('主人的硬盘剩余空间不够：不转，给原片；腾出来后照常转', async () => {
  const url = upload('5_满.mp4');
  GUEST_UPLOAD.spare = Number.MAX_SAFE_INTEGER;
  assert.ok((await get(url)).body.equals(fs.readFileSync(sample)));
  assert.deepEqual(cached(), []);
  GUEST_UPLOAD.spare = 1;
  await get(url);
  assert.equal(cached().length, 1);
});

test('排队时对方已经走了：轮到时跳过', async () => {
  const first = get(upload('6_慢.mp4', slow));
  await sleep(100);
  const ctrl = new AbortController();
  const left = [1, 2].map((i) => get(upload(`6_${i}.mp4`), { signal: ctrl.signal }).catch(() => 'left'));
  await sleep(100);
  ctrl.abort();
  assert.deepEqual(await Promise.all(left), ['left', 'left']);
  await first;
  await get(upload('6_后来的.mp4'));
  assert.equal(cached().length, 2);
});

test('排队时切换了版本：各自拿到自己那一版，切回来也对；没指明版本的不让浏览器存着', async () => {
  const add = async (id, sec) => { const v = await registerOutput(make(path.join(EDIT, `${id}_cut.mp4`), sec), {}, id); return v; };
  const [a, b] = [await add('v901', 1), await add('v902', 3)];
  const length = async (r) => { assert.equal(r.status, 200); const f = path.join(TMP, 'got.mp4'); fs.writeFileSync(f, r.body); return Math.round((await probe(f)).duration); };
  commitVersion(a);
  const urlA = session.final.url;
  const busy = get(upload('7_慢.mp4', slow));
  await sleep(100);
  const waiting = get(urlA);
  await sleep(100);
  commitVersion(b);
  const urlB = session.final.url;
  const waitingB = get(urlB);
  await busy;
  assert.deepEqual([await length(await waiting), await length(await waitingB)], [1, 3]);
  moveVersion(-1);
  assert.equal(await length(await get(session.final.url)), 1);
  assert.equal(await length(await get(urlB)), 3);
  const plain = await get('/files/edit/final.mp4');
  assert.equal(await length(plain), 1);
  assert.doesNotMatch(plain.cache || '', /max-age=[1-9]/);
  assert.ok((await get(`${urlB}&full=1`)).body.equals(fs.readFileSync(b.path)));
  b.from = '找不到来源的'; // 说不清来历的不给看
  assert.equal((await get(urlB)).status, 403);
  assert.equal((await get('/files/edit/final.mp4?v=nope')).status, 403);
});

const until = async (what, fn, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const r = fn(); if (r) return r; } throw new Error(`没等到：${what}`); };
const transcoding = () => Number(spawnSync('pgrep', ['-P', String(process.pid), '-f', 'cache/light']).stdout.toString().trim().split('\n')[0]) || 0;

test('转码优先级低；看的人都走了，过一会儿就停，下次来还能再做', async () => {
  LIGHT.grace = 50; // 短一点，别等到它自己转完
  const url = upload('9_慢.mp4', slow);
  const ctrl = new AbortController();
  const gone = get(url, { signal: ctrl.signal }).catch(() => {});
  const pid = await until('开始转码', transcoding);
  await until('优先级调低', () => { try { return os.getPriority(pid) >= 10; } catch { return false; } }, 2000);
  ctrl.abort();
  await gone;
  await until('停下', () => !transcoding(), 3000);
  await until('没转完的临时文件清掉', () => !cached().length, 3000);
  await get(url);
  assert.equal(cached().length, 1);
});

test('断线后马上重连：接着转，不从头来', async () => {
  LIGHT.grace = 400;
  const url = upload('10_慢.mp4', slow);
  const ctrl = new AbortController();
  const gone = get(url, { signal: ctrl.signal }).catch(() => {});
  const pid = await until('开始转码', transcoding);
  ctrl.abort();
  await gone;
  await sleep(100);
  const back = get(url);
  await sleep(500);
  assert.equal(transcoding(), pid);
  assert.ok((await back).body.length < fs.statSync(slow).size);
  assert.equal(cached().length, 1);
});

test('清缓存不删正在看的；腾不出地方就给原片', async () => {
  const url = upload('11_慢.mp4', slow);
  const res = await new Promise((r) => { http.get(base + url, (x) => { x.pause(); r(x); }); }); // 收到开头就停住：还在看
  const [held] = cached();
  const size = fs.statSync(path.join(CACHE, held)).size;
  LIGHT.each = LIGHT.total = size;
  const next = upload('11_后来的.mp4');
  assert.ok((await get(next)).body.equals(fs.readFileSync(sample)));
  assert.deepEqual(cached(), [held]);
  res.destroy();
  await sleep(100);
  await get(next); // 看完了就能腾出来
  assert.equal(cached().length, 1);
  assert.notEqual(cached()[0], held);
});

test('上传和转码同时写：合起来算，不会低于给主人留的空间', async (t) => {
  const MB = 1024 ** 2;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: 1000, bsize: MB }));
  LIGHT.each = 60 * MB;
  GUEST_UPLOAD.spare = 900 * MB; // 还能写 100 MB
  const send = () => {
    const req = http.request(`${base}/api/upload`, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': 50 * MB } });
    req.on('error', () => {});
    req.write('--x\r\n');
    const status = Promise.race([new Promise((r) => { req.on('response', (x) => { x.resume(); r(x.statusCode); }); }), sleep(300).then(() => '收下了')]);
    return { req, status };
  };
  const busy = get(upload('12_慢.mp4', slow));
  await until('开始转码', transcoding);
  const a = send();
  assert.equal(await a.status, 507);
  a.req.destroy();
  await busy;
  const b = send();
  assert.equal(await b.status, '收下了');
  assert.ok((await get(upload('12_后来的.mp4'))).body.equals(fs.readFileSync(sample)), '上传占着空间，不该再转');
  b.req.destroy();
  await sleep(100);
  assert.ok(!(await get(upload('12_最后.mp4'))).body.equals(fs.readFileSync(sample)));
});

test('删临时文件时出错：占的空间额度照样还回来', async (t) => {
  const MB = 1024 ** 2;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: 1000, bsize: MB }));
  LIGHT.each = 60 * MB;
  GUEST_UPLOAD.spare = 900 * MB; // 只够同时做一份
  const rm = fs.rmSync;
  const broken = t.mock.method(fs, 'rmSync', (p, o) => { if (String(p).endsWith('.mp4.tmp')) throw new Error('删不掉'); return rm(p, o); });
  await get(upload('13_1.mp4'));
  broken.mock.restore();
  assert.ok(!(await get(upload('13_2.mp4'))).body.equals(fs.readFileSync(sample)), '额度没还，后面的都转不了');
});
