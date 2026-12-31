// 演示链接：演示里的东西访客都能看，主人电脑上的文件进不来；万一有来源在外面的，访客在哪个地址都拿不到
import '../scripts/test-offline.mjs'; // 单独跑这个文件时也不许联网
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-fixed-test-'));
const WS = path.join(TMP, 'workspace');
Object.assign(process.env, { CLIP_WORKSPACE: WS, CLIP_CONFIG: path.join(TMP, 'config.json'), XIAOJIAN_LOCAL_TOKEN: 'tok-123', XIAOJIAN_SHARE_PORT: '3999', DASHSCOPE_API_KEY: '' });
process.env.PATH = '/nonexistent'; // 不让它去用电脑上装的本地转写
const { startServer, stopServer, importPaths } = await import('../server/index.js');
const { session, outside } = await import('../server/state.js');
const { registerOutput, commitVersion, moveVersion } = await import('../server/editor.js');
const { loadDraft, saveDraft, wordsHash } = await import('../server/edits.js');
const { emptyDoc } = await import('../web/edl.js');
const { serialize, applyLibrary } = await import('../server/library.js');
const { defaultCacheFile } = await import('../server/transcribe.js');
const { ffmpegPath, probe } = await import('../server/media.js');
const base = `http://127.0.0.1:${await startServer({ port: 0, host: '127.0.0.1' })}`;
after(async () => { await stopServer(); fs.rmSync(TMP, { recursive: true, force: true }); });

const EDIT = path.join(WS, 'edit');
const own = { 'x-xiaojian-local': 'tok-123', 'content-type': 'application/json' };
const make = (name, sec) => {
  const file = path.join(TMP, name);
  assert.equal(spawnSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=30:d=${sec}`, '-f', 'lavfi', '-i', `sine=d=${sec}`, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]).status, 0);
  return file;
};
const [oldFile, newFile] = [make('旧.mp4', 1), make('新.mp4', 4)];
const get = async (url, headers) => { const r = await fetch(base + url, { headers }); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) }; };
const secs = async (body) => { const f = path.join(TMP, 'got.mp4'); fs.writeFileSync(f, body); return Math.round((await probe(f)).duration); };
const until = async (what, fn) => { for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => { setTimeout(r, 20); })) if (fn()) return; throw new Error(`没等到：${what}`); };
/** 这个文件转写出来会是什么（不联网） */
const says = (file, text) => { const c = defaultCacheFile(file); fs.mkdirSync(path.dirname(c), { recursive: true }); fs.writeFileSync(c, JSON.stringify({ language: 'zh', words: [{ w: text, s: 0.1, e: 0.8 }] })); };
const settled = () => until('转写结束', () => [...session.videos.values()].every((v) => v.status !== 'transcribing'));
async function transcribeAgain() {
  for (const v of session.videos.values()) {
    if (v.kind !== 'source' || v.isImage) continue;
    if (!fs.existsSync(defaultCacheFile(v.path))) says(v.path, v.words?.[0]?.w || '随便说的话'); // 每条都有现成结果，不会去联网
    Object.assign(v, { status: 'error', error: '断了' });
  }
  process.env.DASHSCOPE_API_KEY = 'sk-test'; // 只在读现成结果时填上，不会真的联网
  assert.equal((await fetch(`${base}/api/settings`, { method: 'POST', headers: own, body: '{}' })).status, 200);
  await settled();
  process.env.DASHSCOPE_API_KEY = '';
}
/** 导入主人的一个本机文件。text：里面说的话 */
async function add(from, name, text) {
  const mine = path.join(TMP, name);
  fs.copyFileSync(from, mine);
  delete process.env.XIAOJIAN_SHARE_PORT; // 演示时导入不进来，借日常模式放一个进去，检查兜底
  const { videos: [{ id }], skipped } = await importPaths([mine]);
  process.env.XIAOJIAN_SHARE_PORT = '3999';
  assert.deepEqual(skipped, []);
  await settled();
  const v = session.videos.get(id);
  says(v.path, text);
  await transcribeAgain();
  assert.equal(v.words[0].w, text);
  return { mine, v };
}
const overwrite = async (mine) => { fs.copyFileSync(newFile, mine); says(mine, '新文件里的秘密'); await transcribeAgain(); };
const cutOf = (src, id) => { const f = path.join(EDIT, `${id}_cut.mp4`); fs.copyFileSync(oldFile, f); return registerOutput(f, { map: [{ source_id: src.id, start: 0, end: 1, out_start: 0 }] }, id); };
const reopen = async () => { const data = JSON.parse(JSON.stringify(serialize())); session.videos.clear(); applyLibrary(data); await transcribeAgain(); };

const GETS = ['/api/media/:id', '/api/events', '/api/settings', '/api/edits/:id', '/api/subtitles.srt', '/api/explainer/current', '/api/codefilm/current', '/api/state'];
/** 访客能打开的每个地址都看一遍：不能有新文件的画面或文字 */
async function scan() {
  const secret = fs.readFileSync(newFile);
  const files = [];
  for (const dir of ['uploads', 'edit', 'cache', 'tmp']) for (const f of fs.existsSync(path.join(WS, dir)) ? fs.readdirSync(path.join(WS, dir)) : []) files.push(...['edit', 'uploads', dir].map((d) => `/files/${d}/${encodeURIComponent(f)}`));
  const ids = [...session.videos.keys()];
  const urls = [...GETS.filter((u) => u !== '/api/events').flatMap((u) => (u.includes(':id') ? ids.map((id) => u.replace(':id', id)) : [u])), ...files, '/files/edit/final.mp4', ...ids.map((id) => `/files/edit/final.mp4?v=${id}`), ...[...session.videos.values()].map((v) => v.url)];
  for (const u of new Set(urls)) {
    for (const url of [u, `${u}${u.includes('?') ? '&' : '?'}full=1`]) {
      const { status, body } = await get(url);
      assert.ok(!body.equals(secret), `拿到了新文件：${url}`);
      assert.ok(!body.includes('秘密'), `拿到了新文字：${url}`);
      if (status === 200 && url.includes('.mp4')) assert.ok(await secs(body) < 4, `拿到了新画面：${url}`);
    }
  }
  const ctrl = new AbortController();
  const first = await (await fetch(`${base}/api/events`, { signal: ctrl.signal })).body.getReader().read();
  ctrl.abort();
  assert.doesNotMatch(Buffer.from(first.value).toString(), /秘密/);
}
beforeEach(() => {
  process.env.XIAOJIAN_SHARE_PORT = '3999';
  session.videos.clear();
  Object.assign(session, { final: null, versions: [], versionIndex: -1 });
});

test('扫描没有漏掉访客能打开的接口', () => {
  const code = fs.readFileSync(path.join(import.meta.dirname, '../server/index.js'), 'utf-8');
  assert.deepEqual([...code.matchAll(/app\.get\('([^']+)'/g)].map((m) => m[1]).sort(), [...GETS].sort());
});

const png = path.join(TMP, '主人的图.png');
assert.equal(spawnSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=64x64', '-frames:v', '1', png]).status, 0);
const imageCard = (image) => ({ template: 'image_focus', params: { image, title: '主人写的标题' }, source_id: 's500', word_a: 0, word_b: 0, id: 'c1' });
const upload = async (file, headers = {}) => { const fd = new FormData(); fd.append('files', new Blob([fs.readFileSync(file)]), path.basename(file)); return (await (await fetch(`${base}/api/upload`, { method: 'POST', headers, body: fd })).json()).videos[0]; };
const output = async (id, extra) => { const f = path.join(EDIT, `${id}_cut.mp4`); fs.copyFileSync(oldFile, f); return registerOutput(f, extra, id); };

test('演示中：主人的本机图片进不来，更不会经由图片卡片的中间片、换下的旧片给到访客', async () => {
  const src = await upload(oldFile);
  const r = await importPaths([png]).catch((err) => err);
  const image = r.videos?.[0]?.id;
  if (image) { // 要是进得来，用它做的就不能给访客看
    const mid = await output('v700', { map: [{ source_id: src.id, start: 0, end: 1, out_start: 0 }], recipe: { inserts: { items: [imageCard(image)] } } });
    assert.equal((await get(mid.url)).status, 403, '没定稿的中间片对访客开放了');
  }
  assert.equal(r.status, 403);
});

test('演示中：所有读本机路径的入口都拒绝，主人自己的窗口也一样，不留文件', async () => {
  const count = () => session.videos.size + fs.readdirSync(path.join(WS, 'uploads')).length;
  const before = count();
  for (const file of [oldFile, png, '/System/Library/Sounds/Ping.aiff']) {
    for (const headers of [own, { 'content-type': 'application/json' }]) {
      const r = await fetch(`${base}/api/import`, { method: 'POST', headers, body: JSON.stringify({ paths: [file] }) });
      assert.equal(r.status, 403, file);
    }
    await assert.rejects(importPaths([file]), { status: 403 }); // 拖到 Dock 图标、用「打开方式」走这里
  }
  assert.equal(count(), before);
  // 以后新增读本机路径的入口，要一起加上演示时的拒绝
  const read = (f) => fs.readFileSync(path.join(import.meta.dirname, '..', f), 'utf-8');
  assert.equal(read('server/index.js').match(/origin: 'import'/g).length, 1);
  assert.equal(read('web/app.js').match(/pathForFile/g).length, 1);
});

test('演示中：主人上传的和访客上传的一样，素材、文字稿、中间片、旧版都能看；对话仍各看各的', async () => {
  const src = await upload(oldFile, { 'x-xiaojian-local': 'tok-123' });
  await settled();
  const v = session.videos.get(src.id);
  Object.assign(v, { words: [{ w: '样片的话', s: 0.1, e: 0.8 }], status: 'ready' });
  const [a, mid, b] = [await output('v710', { map: [{ source_id: src.id, start: 0, end: 1, out_start: 0 }] }), await output('v711', { from: 'v710', map: [{ source_id: src.id, start: 0, end: 1, out_start: 0 }] }), await output('v712', { explainer: 'e1', snapshot: { id: 'e1', shots: [] } })];
  commitVersion(a); commitVersion(b);
  for (const u of [src.url, a.url, mid.url, b.url, `/files/edit/final.mp4?v=${a.id}`, session.final.url, `/api/edits/${src.id}`, '/api/explainer/current']) assert.equal((await get(u)).status, 200, u);
  assert.equal(JSON.parse((await get('/api/state')).body).videos.length, 4);
  assert.equal((await fetch(`${base}/api/versions/undo`, { method: 'POST' })).status, 200);
  assert.match((await get('/api/subtitles.srt')).body.toString(), /样片的话/);
  for (const [m, u] of [['GET', '/api/settings'], ['POST', '/api/settings'], ['POST', '/api/export'], ['POST', '/api/reset']]) assert.equal((await fetch(base + u, { method: m })).status, 403, u);
  // 主人传的没转写成：告诉主人，不出现在访客的对话里，也不占访客的上传额度
  assert.ok(session.chat.some((c) => c.role === 'error' && c.retry?.video === src.id));
  assert.ok(!session.guestChat.some((c) => c.retry?.video === src.id));
  assert.equal(v.guest, undefined);
});

test('来源在数据目录以外的：当前版、旧版、中间片、撤销、覆盖、重新转写、重开后，访客一律 403；主人照常；日常不复制', async () => {
  const a = await add(oldFile, 'a5.mp4', '主人的话');
  assert.equal(a.v.path, a.mine);
  assert.ok(!fs.existsSync(path.join(WS, 'imports')));
  session.videos.set('s500', { id: 's500', kind: 'source', origin: 'upload', name: '访客.mp4', path: path.join(WS, 'uploads', 'x.mp4'), url: '/x', status: 'ready', duration: 1, words: [{ w: '访客的话', s: 0.1, e: 0.8 }] });
  fs.copyFileSync(oldFile, path.join(WS, 'uploads', 'x.mp4'));
  session.videos.set('s900', { id: 's900', kind: 'source', origin: 'import', name: '主人的图.png', path: png, url: '/api/media/s900', status: 'ready', isImage: true });
  const map = [{ source_id: 's500', start: 0, end: 1, out_start: 0 }];
  const cut = await cutOf(a.v, 'v805');
  const card = await output('v806', { map, edit: { source_id: 's500', doc: emptyDoc(), words_hash: wordsHash(session.videos.get('s500').words) }, recipe: { inserts: { items: [imageCard('s900')] } } });
  const parked = await output('v807', { map, parked: { items: [imageCard('s900')] } });
  const over = await output('v808', { map, from: 'v806' });
  const anim = await output('v809', { explainer: 'e9', snapshot: { id: 'e9', shots: [imageCard('s900')] } });
  const denied = async () => {
    for (const u of ['/files/edit/final.mp4', '/files/edit/final.mp4?full=1', session.final.url, '/api/subtitles.srt', `/api/edits/${a.v.id}`, `/api/media/${a.v.id}`, '/api/media/s900',
      ...['v805', 'v806', 'v807', 'v808', 'v809'].flatMap((id) => [`/files/edit/${id}_cut.mp4`, `/files/edit/final.mp4?v=${id}`])]) assert.equal((await get(u)).status, 403, u);
    const { videos } = JSON.parse((await get('/api/state')).body);
    assert.deepEqual(videos.map((v) => v.id), ['s500']);
    await scan();
  };
  for (const v of [a.v, cut, card, parked, over, anim]) { assert.ok(outside(v), v.id); commitVersion(v); await denied(); }
  assert.equal((await get('/api/explainer/current')).status, 403);
  saveDraft(session.videos.get('s500'), loadDraft(session.videos.get('s500')).doc, { baseId: 'v806' });
  assert.ok(!(await get('/api/edits/s500')).body.includes('主人写的标题'), '图片卡片上的字给了访客');
  assert.equal((await fetch(`${base}/api/versions/undo`, { method: 'POST' })).status, 403);
  // 风格预览图里用了它，也不给
  const { saveProject } = await import('../server/explainer/project.js');
  saveProject({ id: 'eprev', shots: [imageCard('s900')] });
  fs.writeFileSync(path.join(EDIT, 'preview_eprev_paper.jpg'), 'x');
  session.guestDraft = { id: 'eprev', shots: [] };
  assert.equal((await get('/files/edit/preview_eprev_paper.jpg')).status, 403);
  saveProject({ id: 'eprev', shots: [] });
  assert.equal((await get('/files/edit/preview_eprev_paper.jpg')).status, 200);
  session.guestDraft = null;
  for (let i = 0; i < 4; i++) moveVersion(-1);
  await denied();
  await overwrite(a.mine);
  moveVersion(-1); await denied();
  await reopen(); await denied();
  assert.equal((await get('/files/edit/final.mp4', own)).status, 200);
  assert.equal((await get('/api/subtitles.srt', own)).status, 200);
});

test('没在演示就没有访客：不是小剪自己的窗口，什么都打不开', async () => {
  delete process.env.XIAOJIAN_SHARE_PORT;
  for (const u of ['/api/state', '/api/events', '/files/edit/final.mp4']) assert.equal((await get(u)).status, 403, u);
  assert.equal((await get('/api/state', own)).status, 200);
});
