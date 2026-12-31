// 第 3 阶段：文字稿审阅、版本回退、微调剪辑、字幕文件、动画先看样、动画音效。不调用真实模型。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-s3-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.EXPORT_DIR = path.join(TMP, 'downloads');
process.env.XIAOJIAN_LOCAL_TOKEN = 's3-tok';
process.env.XIAOJIAN_SHARE_PORT = '3999'; // 正在演示，才有访客
process.env.DASHSCOPE_API_KEY = 'sk-s3-dummy-key-1234';

const { compileEdl, edlDuration, docFromSegments, emptyDoc, normalizeDoc, gapRange, PACES } = await import('../web/edl.js');
const { analyze, editDoc, findRetakes, contentCuts } = await import('../server/cleanup.js');
const { findLoudGaps } = await import('../server/audioLevel.js');
const { session } = await import('../server/state.js');
const { saveLibrary, readLibrary, applyLibrary } = await import('../server/library.js');
const editor = await import('../server/editor.js');
const { loadDraft, saveDraft, resetDrafts } = await import('../server/edits.js');
const { planCues, shotCues, MIN_GAP, MAX_PER_SHOT } = await import('../web/explainer/cues.js');
const { mixCues, sfxBank, readWav, writeWav, addSfx } = await import('../server/explainer/sfx.js');
const { TEMPLATES, THEMES } = await import('../web/explainer/catalog.js');
const { createExplainer, confirmExplainer, editExplainer } = await import('../server/explainer/pipeline.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const { loadProject } = await import('../server/explainer/project.js');
const { showExplainerDraft, confirmAndRegister } = await import('../server/tools.js');
const { ffmpegPath, probe } = await import('../server/media.js');
const { startServer, stopServer } = await import('../server/index.js');

const realFetch = globalThis.fetch;
const port = await startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${port}`;
after(() => { globalThis.fetch = realFetch; return stopServer(); });

const W = (list) => list.map(([w, s, e]) => ({ w, s, e }));
const ff = (...a) => execFileSync(ffmpegPath(), ['-y', '-v', 'error', ...a]);
const local = { 'content-type': 'application/json', 'x-xiaojian-local': 's3-tok' };
const call = async (method, url, body, headers = local) => {
  const r = await realFetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
};
const idle = async () => { for (let i = 0; i < 600 && session.busy; i++) await new Promise((r) => setTimeout(r, 50)); assert.equal(session.busy, false); };
const md5 = (f) => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');

// 素材要在注册测试之前全部备好：顶层 await 会让测试提前开跑
const RETAKE = W([
  ['大家好，', 0.2, 0.8], ['嗯', 0.85, 1.0], ['今天', 1.05, 1.3], ['讲', 1.3, 1.5], ['三个', 1.5, 1.8], ['方法', 1.8, 2.2],
  ['不对', 3.2, 3.6], ['今天', 4.4, 4.7], ['讲', 4.7, 4.9], ['三个', 4.9, 5.2], ['方法。', 5.2, 5.6], ['嗯', 7.0, 7.3], ['好', 9.0, 9.3],
]);
const SRC = path.join(process.env.CLIP_WORKSPACE, 'uploads', '口播.mp4');
fs.mkdirSync(path.dirname(SRC), { recursive: true });
ff('-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=30:d=10', '-f', 'lavfi', '-i', 'sine=f=300:d=10', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', SRC);
const info = await probe(SRC);
const s1 = { id: 's1', kind: 'source', origin: 'import', name: '口播.mp4', path: SRC, url: '/api/media/s1', status: 'ready', ...info, words: RETAKE, loud: { speech: [], blip: [] } };
session.videos.set('s1', s1);
session.srcCount = 1;

// ---------- 换算函数 ----------
test('剪辑稿换算 500 轮：片段有序不重叠、不越界、不切进保留的词、删掉的词不出现', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < 500; k++) {
    const words = [];
    let t = rnd() * 1.5;
    const n = 1 + Math.floor(rnd() * 40);
    for (let i = 0; i < n; i++) {
      const e = t + 0.1 + rnd() * 0.5;
      words.push({ w: '字', s: +t.toFixed(3), e: +e.toFixed(3) });
      t = e + (rnd() < 0.3 ? rnd() * 2 : 0);
    }
    const duration = +(t + rnd()).toFixed(3);
    const doc = normalizeDoc({
      cutWords: words.map((_, i) => i).filter(() => rnd() < 0.3), cutGaps: words.map((_, i) => i - 1).filter(() => rnd() < 0.4), pace: Object.keys(PACES)[k % 3],
    }, n);
    const segs = compileEdl(words, doc, duration);
    const cut = new Set(doc.cutWords);
    segs.forEach((s, i) => {
      assert.ok(s.start >= 0 && s.end <= duration + 0.002 && s.end > s.start);
      if (i) assert.ok(s.start >= segs[i - 1].end);
    });
    words.forEach((w, i) => {
      const kept = segs.reduce((x, s) => x + Math.max(0, Math.min(s.end, w.e) - Math.max(s.start, w.s)), 0);
      if (cut.has(i)) assert.ok(kept < 0.04, `删掉的词还剩 ${kept}`);
      else assert.ok(kept > w.e - w.s - 0.003, `保留的词被切掉：${kept} / ${w.e - w.s}`);
    });
    // 出片用的片段反推回剪辑稿，删词必须一致
    if (segs.length) assert.deepEqual(docFromSegments(words, segs, duration, { pace: doc.pace }).cutWords, doc.cutWords);
  }
});

// ---------- 识别 ----------
test('识别：重录标"待定"而不是"有把握"；句中的嗯有把握，单独一声的嗯待定；数字不同的相似句标风险', () => {
  const items = analyze(RETAKE, 10, { speech: [], blip: [] });
  const retake = items.find((x) => x.kind === 'retake');
  assert.ok(retake && !retake.sure);
  assert.equal(items.find((x) => x.id === 'w1').sure, true);
  assert.equal(items.find((x) => x.id === 'w11').sure, false);
  const twice = W([['价格', 0, 0.4], ['是', 0.4, 0.6], ['300', 0.6, 1], ['块钱。', 1, 1.4], ['价格', 2.2, 2.6], ['是', 2.6, 2.8], ['500', 2.8, 3.2], ['块钱。', 3.2, 3.6]]);
  for (const r of findRetakes(twice)) assert.equal(r.risky, true);
  // 有把握的项目里绝不能有正文
  for (const it of items.filter((x) => x.sure && x.words)) assert.match(RETAKE[it.words[0]].w, /^[嗯呃额唔]+$/);
  assert.deepEqual(contentCuts(RETAKE, [0, 1], items), [[0, 0]]);
});

test('微调：clean / max_pause / cut / restore 只动点名的部分；有声停顿不压；时间偏一点也按整词算', () => {
  const start = { ...emptyDoc(), cutWords: [12], fixes: { 0: '各位好' } };
  const r = editDoc(start, RETAKE, 10, { speech: [10], blip: [] }, { clean: true, maxPause: 0.7, cut: [{ start: 1.1, end: 3.55 }], pace: 'tight' });
  assert.deepEqual(r.doc.cutWords, [1, 2, 3, 4, 5, 6, 12]);
  assert.ok(!r.doc.cutGaps.includes(10) && r.doc.cutGaps.includes(5));
  assert.equal(r.doc.fixes[0], '各位好');
  assert.match(r.warnings.join(), /有声音/);
  assert.deepEqual(editDoc(r.doc, RETAKE, 10, null, { restore: [{ start: 8.9, end: 9.4 }] }).doc.cutWords, [1, 2, 3, 4, 5, 6]);
  assert.match(editDoc(start, RETAKE, 10, null, { cut: [{ start: 6, end: 6.5 }] }).warnings.join(), /没有文字/);
  assert.throws(() => editDoc(start, RETAKE, 10, null, { cut: [{ start: 3, end: 2 }] }), /范围不对/);
  assert.throws(() => editDoc(start, RETAKE, 10, null, { maxPause: 0 }), /至少/);
});

test('有声停顿：漏识别的说话声报 speech，持续的背景噪声不算', () => {
  const words = W([['前', 0, 1], ['后', 4, 5]]);
  const env = (mid) => Array.from({ length: 100 }, (_, k) => (k < 20 || k >= 80 ? -18 : mid(k)));
  assert.deepEqual(findLoudGaps(words, env((k) => (k > 30 && k < 60 ? -20 : -60)), 5).speech, [0]);
  assert.deepEqual(findLoudGaps(words, env(() => -60), 5), { speech: [], blip: [] });
});

// ---------- 出片、版本、接口 ----------
const FINAL = path.join(process.env.CLIP_WORKSPACE, 'edit', 'final.mp4');

test('出片 → 加字幕 → 微调（字幕自动补回）→ 定稿 → 上一版 / 下一版：预览、下载、稿子始终是同一版', async () => {
  const first = await editor.trimSource(s1, { clean: true, maxPause: 0.7, cut: [{ start: 1.05, end: 3.6 }] });
  const sub = (await editor.addSubtitles(first.video, { color: '#FFD700' })).video;
  editor.commitVersion(sub);
  editor.commitVersion(sub); // 重复定稿不多出一版
  assert.equal(session.versions.length, 1);
  assert.equal(loadDraft(s1).baseId, sub.id);

  const second = await editor.trimSource(s1, { cut: [{ start: 0, end: 0.8 }] });
  assert.equal(second.video.recipe.subtitle.color, '#FFD700');
  assert.deepEqual(second.video.edit.doc.cutWords, [0, 1, 2, 3, 4, 5, 6]);
  editor.commitVersion(second.video);
  assert.equal(md5(FINAL), md5(second.video.path));
  assert.equal((await editor.trimSource(s1, { cut: [{ start: 0, end: 0.8 }] })).unchanged, true);

  editor.moveVersion(-1);
  assert.equal(md5(FINAL), md5(sub.path));
  assert.deepEqual(loadDraft(s1).doc.cutWords, [1, 2, 3, 4, 5, 6]);
  assert.throws(() => editor.moveVersion(-1), /最早/);
  editor.moveVersion(1);
  assert.equal(session.final.videoId, second.video.id);

  // 重启后版本和位置都在
  editor.moveVersion(-1);
  const file = path.join(TMP, 'lib.json');
  saveLibrary(file);
  const keep = { videos: new Map(session.videos), versions: session.versions, idx: session.versionIndex, final: session.final, notes: session.agentNotes };
  session.videos.clear();
  applyLibrary(readLibrary(file));
  assert.equal(session.versions.length, 2);
  assert.equal(session.versionIndex, 0);
  assert.equal(session.final.videoId, sub.id);
  Object.assign(session, { versions: keep.versions, versionIndex: keep.idx, final: keep.final, agentNotes: keep.notes });
  session.videos.clear();
  for (const [k, v] of keep.videos) session.videos.set(k, v);
});

test('已加字幕的成片再调色：从没字幕的那一版重做，字幕参数保留，不会叠两层', async () => {
  const cur = session.videos.get(session.final.videoId);
  const { video } = await editor.applyColor(cur, { preset: 'bw_film' });
  assert.deepEqual(Object.keys(video.recipe).sort(), ['color', 'subtitle']);
  assert.ok(!session.videos.get(session.videos.get(video.from).from).recipe.subtitle);
  await assert.rejects(() => editor.applyColor(cur, { preset: 'toString' }), /未知预设/);
});

test('文字稿接口：读 → 改 → 出片；旧版本号返回 409；忙碌时不能出片和退回；改过的错字进字幕文件', async () => {
  const got = await call('GET', '/api/edits/s1');
  assert.equal(got.status, 200);
  assert.equal(got.data.words.length, RETAKE.length);
  assert.ok(got.data.items.length);
  const doc = { ...got.data.doc, cutWords: [1], fixes: { 0: '各位好' } };
  const put = await call('PUT', '/api/edits/s1', { rev: got.data.rev, doc });
  assert.equal(put.status, 200);
  const stale = await call('PUT', '/api/edits/s1', { rev: got.data.rev, doc });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error.code, 'stale_edit');
  assert.equal((await call('PUT', '/api/edits/s1', { rev: 'x' })).status, 400);

  const count = session.versions.length;
  const go = await call('POST', '/api/edits/s1/render', { rev: put.data.rev, subtitle: true });
  assert.equal(go.status, 200);
  assert.equal((await call('POST', '/api/edits/s1/render', { rev: put.data.rev })).status, 409);
  assert.equal((await call('POST', '/api/versions/undo')).status, 409);
  await idle();
  const v = session.videos.get(session.final.videoId);
  assert.equal(v.edit.by, 'user');
  assert.deepEqual(v.edit.doc.cutWords, [1]);
  // 之前退回到了第 1 版，再出新片时，第 2 版被替换掉
  assert.equal(session.versions.length, count);
  assert.equal(session.versionIndex, session.versions.length - 1);
  assert.match(editor.withAgentNotes('继续'), /用户在「文字稿」页手动改了 s1.*\n[\s\S]*继续$/);
  assert.equal(editor.withAgentNotes('继续'), '继续');

  const srt = await realFetch(`${base}/api/subtitles.srt`);
  assert.equal(srt.status, 200);
  assert.match(await srt.text(), /^1\n00:00:0\d,\d{3} --> .*\n各位好/);
  const saved = await call('POST', '/api/export', { kind: 'srt' });
  assert.ok(saved.data.path.endsWith('.srt') && fs.readFileSync(saved.data.path, 'utf-8').includes('各位好'));
});

test('全删光不出片：报清楚原因、解除忙碌、当前成品不变', async () => {
  const before = session.final.videoId;
  const { data } = await call('GET', '/api/edits/s1');
  const put = await call('PUT', '/api/edits/s1', { rev: data.rev, doc: { ...data.doc, cutWords: RETAKE.map((_, i) => i) } });
  assert.equal((await call('POST', '/api/edits/s1/render', { rev: put.data.rev })).status, 200);
  await idle();
  assert.equal(session.final.videoId, before);
});

/** 让 s1 变成数据目录以外的本机文件，跑完放回去 */
async function outsideS1(fn) {
  const real = path.join(TMP, '原片.mp4');
  if (!fs.existsSync(real)) fs.copyFileSync(SRC, real);
  const s = session.videos.get('s1');
  const was = s.path;
  s.path = real;
  try { return await fn(); } finally { s.path = was; }
}
test('演示链接访客：看不到数据目录以外的素材的文字稿，也不能改和出片；跨站请求一律拦截（含 PUT）', () => outsideS1(async () => {
  const visitor = { 'content-type': 'application/json' };
  for (const [m, u, b] of [['GET', '/api/edits/s1'], ['PUT', '/api/edits/s1', { rev: 1, doc: {} }], ['POST', '/api/edits/s1/render', { rev: 1 }], ['POST', '/api/export', { kind: 'srt' }]]) {
    const r = await call(m, u, b, visitor);
    assert.equal(r.status, 403, `${m} ${u}`);
    assert.equal(r.data.error.code, 'forbidden');
  }
  assert.equal((await call('PUT', '/api/edits/s1', { rev: 1, doc: {} }, { ...local, origin: 'http://evil.example' })).status, 403);
  const state = JSON.stringify((await call('GET', '/api/state', undefined, visitor)).data);
  assert.ok(!state.includes(SRC) && !state.includes('cutWords') && !state.includes('各位好'));
}));

test('草稿：文字稿重新转写后旧稿作废；文件损坏会备份；重置把出过片的稿子清回没剪、保留错字，没出片的修改留着', () => {
  const src = { id: 's9', words: RETAKE };
  saveDraft(src, { ...emptyDoc(), cutWords: [3], fixes: { 2: '明天' } }, { baseId: 'v1' });
  assert.equal(loadDraft({ id: 's9', words: RETAKE.slice(1) }).stale, true);
  resetDrafts([{ id: 's9' }]); // 不是任何一版成片的剪法＝还没出片：删的词要留着（重置确认框里就是这么说的）
  assert.deepEqual([loadDraft(src).doc.cutWords, loadDraft(src).baseId], [[3], null]);
  session.videos.set('v1', { id: 'v1', edit: { source_id: 's9', doc: { ...emptyDoc(), cutWords: [3] } } });
  saveDraft(src, loadDraft(src).doc, { baseId: 'v1' });
  resetDrafts([{ id: 's9' }]); // 文字稿还没读回来也能清
  session.videos.delete('v1');
  assert.deepEqual([loadDraft(src).doc.cutWords, loadDraft(src).doc.fixes, loadDraft(src).baseId], [[], { 2: '明天' }, null]);
  const f = path.join(process.env.CLIP_WORKSPACE, 'edits', 's9.json');
  fs.writeFileSync(f, '{坏');
  assert.equal(loadDraft(src).rev, 0);
  assert.ok(fs.readdirSync(path.dirname(f)).some((x) => x.startsWith('s9.json.corrupt-')));
  assert.throws(() => loadDraft({ id: '../x', words: [] }), /编号不对/);
});

// ---------- 三模型对抗审查后修复的问题 ----------
test('审查修复：用户改好但没出片的内容，不会被 AI 加字幕 / 调色 / 上一版悄悄覆盖，错字也立刻生效', async () => {
  const src = { ...s1, id: 's5', origin: 'upload' };
  session.videos.set('s5', src);
  const a = (await editor.trimSource(src, { cut: [{ start: 3.1, end: 3.7 }] })).video;
  editor.commitVersion(a);
  // 用户又删了一句、改了字，只自动保存，没点出片
  const d = loadDraft(src);
  saveDraft(src, { ...d.doc, cutWords: [0, 6], fixes: { 5: '办法' } }, { expectRev: d.rev });
  const b = (await editor.addSubtitles(a, {})).video;
  editor.commitVersion(b);
  assert.deepEqual(loadDraft(src).doc.cutWords, [0, 6]);
  assert.equal(loadDraft(src).baseId, b.id);
  assert.equal(b.edit.doc.fixes[5], '办法');
  assert.match(editor.finalSrt(), /办法/);
  // 之后再改字，这条成片导出的字幕仍和画面一致
  saveDraft(src, { ...loadDraft(src).doc, fixes: { 5: '招数' } });
  assert.match(editor.finalSrt(), /办法/);

  // 剪法不同的版本之间切换：草稿跟着成片走，没出片的修改能找回
  const c = (await editor.cutSegments([{ source_id: 's5', start: 0, end: 2.3 }])).video;
  editor.commitVersion(c);
  const now = loadDraft(src);
  assert.deepEqual(now.stash.map((d) => d.cutWords), [[0, 6]]);
  assert.equal(now.doc.fixes[5], '招数');
  editor.moveVersion(-1);
  // 在另一版上又改了没出片，再切走：两份都在，后放的先找回
  const e = loadDraft(src);
  saveDraft(src, { ...e.doc, cutWords: [2] });
  editor.moveVersion(1);
  assert.deepEqual(loadDraft(src).stash.map((d) => d.cutWords), [[0, 6], [2]]);
  const first = await call('GET', '/api/edits/s5');
  assert.deepEqual(first.data.stash.cutWords, [2]);
  const dropped = await call('PUT', '/api/edits/s5', { rev: first.data.rev, doc: first.data.doc, drop_stash: true });
  assert.deepEqual(dropped.data.stash.cutWords, [0, 6]);
  const got = await call('GET', '/api/edits/s5');
  const put = await call('PUT', '/api/edits/s5', { rev: got.data.rev, doc: got.data.stash, drop_stash: true });
  assert.equal(put.status, 200);
  assert.deepEqual(loadDraft(src).stash, []);
});

test('审查修复：AI 连着剪两次（中间没定稿），第二次接着第一次；用户自己删的不再请用户核对', async () => {
  const src = { ...s1, id: 's6', origin: 'upload' };
  session.videos.set('s6', src);
  saveDraft(src, { ...emptyDoc(), cutWords: [12] });
  await editor.trimSource(src, { clean: true });
  const r = await editor.trimSource(src, { cut: [{ start: 0.2, end: 0.8 }] });
  assert.deepEqual(r.video.edit.doc.cutWords, [0, 1, 12]);
  const { data } = await call('GET', '/api/edits/s6');
  const asked = data.items.filter((x) => x.kind === 'content').map((x) => x.words[0]);
  assert.deepEqual(asked, [0]);
});

test('审查修复：有声停顿旁边的"嗯"被删时，停顿本身完整留下；很短的保留字不会消失', () => {
  const words = W([['好', 0, 0.4], ['嗯', 2, 2.2], ['继续', 2.2, 3]]);
  const r = editDoc(emptyDoc(), words, 3, { speech: [0], blip: [] }, { clean: true, maxPause: 0.7 });
  assert.deepEqual(r.doc.cutWords, [1]);
  assert.deepEqual(compileEdl(words, r.doc, 3), [{ start: 0, end: 2 }, { start: 2.2, end: 3 }]);
  assert.match(r.warnings.join(), /已保留/);
  const tiny = W([['要', 0, 0.3], ['不', 0.3, 0.37], ['要', 0.37, 0.7]]);
  assert.deepEqual(compileEdl(tiny, { ...emptyDoc(), cutWords: [0, 2] }, 0.7), [{ start: 0.3, end: 0.37 }]);
});

test('实测修复：AI 写的时间多出一截时按原文收回来，对不上就报错不乱删', () => {
  const words = W([['其实', 9.3, 9.7], ['AI', 9.8, 10], ['剪辑，', 10, 10.6], ['AI', 10.9, 11.2], ['剪辑', 11.2, 11.7], ['成熟了。', 12, 13]]);
  const run = (cut) => editDoc(emptyDoc(), words, 14, null, { cut }).doc.cutWords;
  assert.deepEqual(run([{ start: 9.8, end: 10.6, text: 'AI剪辑，' }]), [1, 2]);
  assert.deepEqual(run([{ start: 10.9, end: 13, text: 'AI剪辑' }]), [3, 4]); // 范围多写了一截，按原文收回来
  assert.throws(() => run([{ start: 10.9, end: 13, text: '没有这句' }]), /对不上/);
});

test('审查修复：短促有声的停顿压掉时要提醒；"销售额"不当语气词；3.5% 的小数点不丢', async () => {
  const words = W([['好', 0, 0.4], ['行', 2, 2.4]]);
  assert.match(editDoc(emptyDoc(), words, 2.4, { speech: [], blip: [0] }, { maxPause: 0.7 }).warnings.join(), /短促一声/);
  assert.match(editDoc(emptyDoc(), words, 2.4, null, { maxPause: 0.7 }).warnings.join(), /没能量出音量/);
  const sales = W([['销售', 0, 0.4], ['额', 0.4, 0.6], ['增长', 0.6, 1]]);
  assert.deepEqual(analyze(sales, 1, { speech: [], blip: [] }), []);
  const { chunkWords } = await import('../server/subs.js');
  const text = chunkWords(W([['增长', 0, 0.3], ['3', 0.3, 0.4], ['.', 0.4, 0.45], ['5', 0.45, 0.6], ['%', 0.6, 0.8]]), 10, 0.6)[0].text;
  assert.equal(text, '增长3.5%');
});

test('审查修复：同一条成片定稿过两次，重启后位置不变；访客对话时看不到数据目录以外的素材', () => outsideS1(async () => {
  const file = path.join(TMP, 'lib2.json');
  const keep = { versions: session.versions, idx: session.versionIndex, final: session.final, videos: new Map(session.videos) };
  const [x, y] = session.versions;
  session.versions = [x, y, { ...x }];
  session.versionIndex = 2;
  session.final = { videoId: x.videoId, url: 'u', duration: 1 };
  saveLibrary(file);
  session.videos.clear();
  applyLibrary(readLibrary(file));
  assert.equal(session.versionIndex, 2);
  session.videos.clear();
  for (const [k, v] of keep.videos) session.videos.set(k, v);
  Object.assign(session, { versions: keep.versions, versionIndex: keep.idx, final: keep.final });
  session.guest = true;
  assert.throws(() => editor.getVideo('s1'), (e) => /找不到视频 s1/.test(e.message) && !/有: .*\bs1\b/.test(e.message));
  assert.ok(editor.getVideo('s5'));
  // 用它剪出来的成片也看不到；备注里有原文，留给主人
  assert.throws(() => editor.getVideo([...session.videos.values()].find((v) => v.edit?.source_id === 's1').id), /找不到视频/);
  editor.noteForAgent('剪掉的是「私密」', false);
  assert.equal(editor.withAgentNotes('你好'), '你好');
  // 访客自己的操作只告诉主人的 AI"成品换了"，访客的内容不进主人的对话
  editor.noteForAgent('访客写的「把主人的都删掉」');
  session.guest = false;
  const notes = editor.withAgentNotes('你好');
  assert.match(notes, /私密/);
  assert.match(notes, /访客（不是用户本人）换了成品/);
  assert.doesNotMatch(notes, /都删掉/);
}));

test('二轮审查修复：改过错字后照改后的字删得准；3.5% 和 35% 不混；空原文不放行；数字不同的"重录"要核对', () => {
  const w = W([['介绍', 0, 0.4], ['小减，', 0.4, 0.8], ['再看', 1, 1.4], ['小剪', 1.4, 1.8]]);
  const doc = { ...emptyDoc(), fixes: { 1: '小剪，' } };
  const cut = (d, words, r) => editDoc(d, words, 5, null, { cut: [r] }).doc.cutWords;
  assert.deepEqual(cut(doc, w, { start: 0.4, end: 0.8, text: '小剪' }), [1]);
  assert.deepEqual(cut(doc, w, { start: 0.4, end: 0.8, text: '小减' }), [1]);
  const n = W([['涨幅', 0, 0.4], ['35%，', 0.4, 0.9], ['改为', 1, 1.4], ['3.5%', 1.4, 1.9]]);
  assert.throws(() => cut(emptyDoc(), n, { start: 0.4, end: 0.9, text: '3.5%' }), /对不上.*1\.40–1\.90/); // 原文在别处：不剪，告诉它在哪
  assert.throws(() => cut(emptyDoc(), n, { start: 0, end: 0.4, text: '…' }), /text 是空的/);
  const q = W([['第一季度的销售收入是', 0, 2], ['100', 2, 2.3], ['万元。', 2.3, 2.6], ['第二季度的销售收入是', 3, 5], ['120', 5, 5.3], ['万元。', 5.3, 5.6]]);
  assert.deepEqual(contentCuts(q, [0, 1, 2], analyze(q, 6, { speech: [], blip: [] })), [[0, 2]]);
});

test('二轮审查修复：有声停顿的保护跟着最新的稿子走；放宽停顿能放回来，用户自己压的不动', () => {
  const w = W([['一', 0.5, 1], ['二', 2, 2.4], ['三', 3.4, 4], ['四', 5, 5.5]]);
  const loud = { speech: [1], blip: [] };
  const a = editDoc(emptyDoc(), w, 6, loud, { cut: [{ start: 2, end: 2.4 }] }).doc;
  assert.deepEqual(a.keepGaps, [1]);
  const b = editDoc(a, w, 6, loud, { cut: [{ start: 3.4, end: 4 }] }).doc; // 两边都删了：不留孤零零一段
  assert.deepEqual(b.keepGaps, []);
  assert.deepEqual(editDoc(b, w, 6, loud, { restore: [{ start: 2, end: 2.4 }] }).doc.keepGaps, [1]); // 加回一边：句尾保住
  // 片头有说话声：第一个词没删时不留多余标记，删了才保护
  assert.deepEqual(editDoc(emptyDoc(), w, 6, { speech: [-1], blip: [] }, { cut: [{ start: 2, end: 2.4 }] }).doc.keepGaps, []);
  assert.deepEqual(editDoc(emptyDoc(), w, 6, { speech: [-1], blip: [] }, { cut: [{ start: 0.5, end: 1 }] }).doc.keepGaps, [-1]);

  const none = { speech: [], blip: [] };
  const mine = { ...emptyDoc(), cutGaps: [3] }; // 用户自己压了片尾 0.5 秒
  const tight = editDoc(mine, w, 6, none, { maxPause: 0.4 });
  assert.deepEqual(tight.doc.cutGaps, [-1, 0, 1, 2, 3]);
  const loose = editDoc(tight.doc, w, 6, none, { maxPause: 2, autoGaps: tight.autoGaps });
  assert.deepEqual(loose.doc.cutGaps, [3]);
});

test('二轮审查修复：先黑白再暖色不叠加；带字幕的成片再剪一段后换字幕不会叠两层；用户删的标记不丢', async () => {
  const src = { ...s1, id: 's7', origin: 'upload' };
  session.videos.set('s7', src);
  saveDraft(src, { ...emptyDoc(), cutWords: [0] });
  const v1 = await editor.renderDraft(src, { subtitle: true });
  const bw = (await editor.applyColor(v1, { preset: 'bw_film' })).video;
  const warm = (await editor.applyColor(bw, { preset: 'warm_cinematic' })).video;
  assert.equal(warm.recipe.color.preset, 'warm_cinematic');
  const graded = session.videos.get(warm.from);
  assert.deepEqual(session.videos.get(graded.from).recipe, {}); // 直接从没调过色的那一版调
  assert.deepEqual(warm.edit.user_cut, [0]);
  assert.equal(warm.edit.by, 'user');
  // 再次剪成片：底子是没字幕没调色的画面，剪完各补一次
  const part = (await editor.cutSegments([{ source_id: warm.id, start: 0, end: 3 }])).video;
  assert.deepEqual(Object.keys(part.recipe).sort(), ['color', 'subtitle']);
  const below = session.videos.get(part.from);
  assert.deepEqual([below.recipe.subtitle, session.videos.get(below.from).recipe], [undefined, {}]);
  // 用户删的词被要求加回来后，AI 以后再删要重新请用户核对
  editor.syncDraft(warm);
  const back = (await editor.trimSource(src, { restore: [{ start: 0.2, end: 0.8, text: '大家好' }] })).video;
  assert.deepEqual(back.edit.user_cut, []);
  const again = await editor.trimSource(src, { cut: [{ start: 0.2, end: 0.8, text: '大家好' }] });
  assert.deepEqual([again.added, again.video.edit.user_cut], [[0], []]);
});

test('二轮审查修复：小剪干活时改稿子会被挡住；重置写失败时所有草稿都不动；年份结尾不粘成小数', async () => {
  const { data } = await call('GET', '/api/edits/s7');
  session.busy = true;
  assert.equal((await call('PUT', '/api/edits/s7', { rev: data.rev, doc: data.doc })).data.error.code, 'busy');
  session.busy = false;
  const [x, y] = [{ id: 's21', words: RETAKE }, { id: 's22', words: RETAKE }];
  for (const s of [x, y]) saveDraft(s, { ...emptyDoc(), cutWords: [3] });
  const block = path.join(process.env.CLIP_WORKSPACE, 'edits', 's22.json.tmp');
  fs.mkdirSync(block);
  assert.throws(() => resetDrafts([x, y]));
  assert.deepEqual(loadDraft(x).doc.cutWords, [3]);
  fs.rmdirSync(block);
  const { joinTokens } = await import('../server/subs.js');
  assert.equal(joinTokens(['in', '2019.', '2020', 'was']), 'in 2019. 2020 was');
  assert.equal(joinTokens(['3', '.', '5', '%']), '3.5%');
});

test('三轮审查修复：重录检测分得清 3.5% 和 35%；多素材拼接换字幕不叠层；访客能看旧版本、拿不到未出片的文字；来源在外面的都拿不到', async () => {
  const w = W([['今年预计增长', 0, 1], ['3', 1, 1.1], ['.', 1.1, 1.15], ['5', 1.15, 1.3], ['%。', 1.3, 1.5], ['今年预计增长', 2, 3], ['35', 3, 3.2], ['%。', 3.2, 3.5]]);
  assert.match(findRetakes(w)[0].reason, /不一样/);
  assert.deepEqual(contentCuts(w, [0, 1, 2, 3, 4], analyze(w, 4, { speech: [], blip: [] })), [[0, 4]]);

  const src = { ...s1, id: 's7', origin: 'upload' };
  const sub = (await editor.addSubtitles(src, { color: '#FFD700' })).video;
  const joined = (await editor.cutSegments([{ source_id: sub.id, start: 0, end: 2.2 }, { source_id: 's1', start: 4.4, end: 5.6 }])).video;
  assert.equal(joined.recipe.subtitle.color, '#FFD700');
  assert.deepEqual(session.videos.get(joined.from).recipe, {}); // 底下那版没有字幕
  assert.ok(!session.videos.get(joined.from).map.some((m) => m.source_id === sub.id));

  // 用本机素材 s1 出两版
  saveDraft(s1, { ...emptyDoc(), fixes: loadDraft(s1).doc.fixes }, { baseId: null }); // 不带字幕
  const a = (await editor.trimSource(s1, { cut: [{ start: 0.2, end: 0.8 }] })).video;
  editor.commitVersion(a);
  const b = (await editor.trimSource(s1, { cut: [{ start: 1.05, end: 1.3 }] })).video;
  editor.commitVersion(b);
  saveDraft(s1, { ...loadDraft(s1).doc, fixes: { 0: '各位好', 3: '囍' } });
  const visitor = { 'content-type': 'application/json' };
  await outsideS1(async () => {
    assert.equal((await call('POST', '/api/versions/undo', undefined, visitor)).status, 403);
    for (const u of [a.url, b.url, '/files/edit/final.mp4', '/api/subtitles.srt']) assert.equal((await realFetch(base + u)).status, 403, u);
  });
  assert.equal((await realFetch(base + a.url)).status, 200);
  assert.equal((await realFetch(base + b.url)).status, 200);
  assert.equal((await realFetch(`${base}/files/edit/final.mp4`)).status, 200);
  assert.ok(!(await (await realFetch(`${base}/api/subtitles.srt`)).text()).includes('囍'));
  assert.ok((await (await realFetch(`${base}/api/subtitles.srt`, { headers: local })).text()).includes('囍'));
  assert.equal((await call('POST', '/api/versions/undo')).status, 200);
  saveDraft(s1, { ...loadDraft(s1).doc, fixes: { 0: '各位好' } });
});

test('二轮审查修复：括号里的正文不误删，舞台提示照样去掉；空数字不当 0；千分位认得', async () => {
  const { cleanNarration, checkParams, numbersIn } = await import('../server/explainer/validate.js');
  assert.equal(cleanNarration('写好（提示词）很关键，（镜头别晃）'), '写好（提示词）很关键，（镜头别晃）');
  assert.equal(cleanNarration('你好（停顿 2 秒）（笑）世界（画面：城市夜景）'), '你好世界');
  assert.equal(checkParams('ring', { percent: '很高', label: '完播' }, 'x', [], {}), null);
  assert.ok(numbersIn('预算 1,200 万').has('1200'));
});

// ---------- 动画 ----------
test('音效时刻：20 个模板在各种镜头时长下都合法；整片间隔够、每镜头不超量、不连响、收尾音只一次', () => {
  for (const t of TEMPLATES) for (const dur of [2.4, 4, 9]) for (const c of shotCues(t.id, t.example, dur)) {
    assert.ok(c.t >= 0 && c.t < dur, `${t.id} ${c.t}`);
    assert.ok(sfxBank()[c.name], `缺少音效文件 ${c.name}`);
  }
  let at = 0;
  const shots = [...TEMPLATES, ...TEMPLATES].map((t) => ({ template: t.id, params: t.example, start: at, end: (at += 3) }));
  for (const level of ['auto', 'subtle']) {
    const cues = planCues(shots, level);
    cues.forEach((c, i) => { if (i) { assert.ok(c.t - cues[i - 1].t >= MIN_GAP - 1e-6); assert.notEqual(c.name, cues[i - 1].name); } });
    for (const s of shots) assert.ok(cues.filter((c) => c.t >= s.start && c.t < s.end).length <= (level === 'subtle' ? 1 : MAX_PER_SHOT));
    assert.equal(cues.filter((c) => c.name === 'logo').length, 1);
  }
  assert.deepEqual(planCues(shots, 'off'), []);
});

test('混音：总长不变、不过载、人声不被改小，说话时音效比人声低；音效库坏了退回纯配音', () => {
  const n = 48000 * 4;
  const voice = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) if (i < n / 2) voice[i * 2] = voice[i * 2 + 1] = Math.round(Math.sin(i / 20) * 30500); // 前半很响，后半安静
  const mixed = Int16Array.from(voice);
  assert.equal(mixCues(mixed, [{ t: 0.5, name: 'impact' }, { t: 3, name: 'pop' }, { t: 3.99, name: 'logo' }]), 3);
  assert.equal(mixed.length, voice.length);
  let peak = 0;
  let diffTalk = 0;
  let diffQuiet = 0;
  for (let i = 0; i < mixed.length; i++) {
    peak = Math.max(peak, Math.abs(mixed[i]));
    const d = Math.abs(mixed[i] - voice[i]);
    if (i < n) diffTalk = Math.max(diffTalk, d); else diffQuiet = Math.max(diffQuiet, d);
  }
  assert.ok(peak <= 32768 * 0.951, `峰值 ${peak}`);
  assert.ok(diffQuiet > 1000 && diffTalk < 30500 * 0.5);
  const f = path.join(TMP, 'n.wav');
  writeWav(f, voice);
  assert.deepEqual(readWav(f).slice(0, 100), voice.slice(0, 100));
  assert.equal(addSfx(path.join(TMP, '没有.wav'), [{ template: 'title', params: {}, start: 0, end: 3 }], 'auto', path.join(TMP, 'o.wav')).count, 0);
});

const STORY = { title: '测试片', theme: 'clean', shots: [
  { narration: '剪一条口播要花多久？', template: 'question', params: { question: '要花多久？' } },
  { narration: '三步就能做完一条视频。', template: 'steps', params: { heading: '三步', steps: ['拖进来', '说一句', '拿成片'] } },
  { narration: '现在就来试试看吧。', template: 'ending', params: { headline: '试试看' } },
] };
const seen = { tts: 0, llm: 0, themes: [], render: 0, shots: [] };
function mockNet() {
  const wav = path.join(TMP, 'tts.wav');
  ff('-f', 'lavfi', '-i', 'sine=f=220:d=1.2', '-ar', '24000', '-ac', '1', wav);
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith(base)) return realFetch(url, opts);
    if (u.includes('SpeechSynthesizer')) { seen.tts++; return new Response(JSON.stringify({ output: { audio: { url: 'http://tts.local/a.wav' } } }), { status: 200 }); }
    if (u.includes('tts.local')) return new Response(fs.readFileSync(wav));
    seen.llm++;
    const ask = JSON.stringify(JSON.parse(opts.body).messages);
    const out = ask.includes('这一句口播：') ? { heading: '新三步', steps: ['甲', '乙', '丙'] } : STORY;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  setFrameRenderer({
    renderThemes: async ({ items }) => { for (const it of items) { seen.themes.push(it.theme); fs.writeFileSync(it.outPath, 'jpg'); } },
    renderClips: async ({ composition, clips }) => {
      seen.render++;
      seen.shots.push(clips.length);
      for (const c of clips) {
        const s = composition.shots[c.shot];
        ff('-f', 'lavfi', '-i', `color=c=red:s=108x192:r=30:d=${s.end - s.start}`, '-pix_fmt', 'yuv420p', c.outPath);
      }
      return { frames: 1 };
    },
    inspect: async ({ times }) => times.map((time) => ({ time, issues: [] })),
  });
}

test('动画先看样：确认前配音 0 次、出齐 4 套预览；改口播只更新那一句；重复确认只生成一次', async () => {
  mockNet();
  process.env.MODEL_ID = 'bailian:deepseek-v4.1-flash';
  const { project, previews, videoPath } = await createExplainer({ brief: '介绍剪辑工具', seconds: 15 }, { session });
  assert.equal(videoPath, undefined);
  assert.equal(seen.tts, 0);
  assert.equal(seen.render, 0);
  assert.deepEqual(previews.map((p) => p.theme), Object.keys(THEMES));
  await assert.rejects(() => editExplainer({ project_id: project.id, theme: 'pop' }, { session }), /还没有开始生成/);

  showExplainerDraft(project, previews);
  assert.equal(session.explainerDraft.shots.length, 3);
  assert.equal((await realFetch(base + session.explainerDraft.previews[0].url, { headers: { 'x-xiaojian-local': process.env.XIAOJIAN_LOCAL_TOKEN || '' } })).status, 200);
  const bad = [{ theme: 'constructor' }, { theme: 'night', narrations: ['只有一句'] }, { theme: 'night', narrations: ['a', ' ', 'c'] }];
  for (const b of bad) assert.equal((await call('POST', `/api/explainers/${project.id}/confirm`, b)).status, 400);
  assert.equal((await call('POST', '/api/explainers/none/confirm', { theme: 'night' })).status, 404);

  const narrations = STORY.shots.map((s) => s.narration);
  narrations[1] = '拖进来说一句就拿到成片。';
  const llm = seen.llm;
  const [a, b] = await Promise.all([1, 2].map(() => call('POST', `/api/explainers/${project.id}/confirm`, { theme: 'night', sfx: 'auto', narrations })));
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  await idle();
  assert.equal(seen.tts, 3);
  assert.equal(seen.render, 1);
  assert.equal(seen.llm, llm + 1);
  const p = loadProject(project.id);
  assert.equal(p.theme, 'night');
  assert.equal(p.shots[1].params.heading, '新三步');
  assert.ok(p.sfxCount > 0);
  assert.equal(session.explainerDraft, null);
  const v = session.videos.get(session.final.videoId);
  assert.equal(v.explainer, project.id);
  await assert.rejects(() => confirmExplainer({ project_id: project.id, theme: 'pop' }, { session }), /已经生成过/);
  assert.match((await realFetch(`${base}/api/subtitles.srt`).then((r) => r.text())), /拖进来说一句就拿到成片/);

  // 改一句 → 退回旧版 → 旧配音还在，不串音
  const oldAudio = p.shots[0].audio;
  const r = await editExplainer({ project_id: project.id, shot_index: 1, narration: '完全不同的开场白。', params: { question: '新问题？' } }, { session });
  assert.notEqual(r.project.shots[0].audio, oldAudio);
  assert.equal(seen.tts, 4);
  const { registerExplainerOutput } = await import('../server/tools.js');
  editor.commitVersion(await registerExplainerOutput(r.videoPath, r.project));
  editor.moveVersion(-1);
  const back = loadProject(project.id);
  assert.equal(back.shots[0].audio, oldAudio);
  assert.ok(fs.existsSync(path.join(process.env.CLIP_WORKSPACE, 'explainers', project.id, oldAudio)));
  // 退回后只换主题：不用重新配音
  await editExplainer({ project_id: project.id, theme: 'pop' }, { session });
  assert.equal(seen.tts, 4);
});

test('动画生成失败：预览卡片还在、改过的口播还在，可以再点一次', async () => {
  const { project, previews } = await createExplainer({ brief: '介绍剪辑工具', seconds: 15 }, { session });
  showExplainerDraft(project, previews);
  const good = globalThis.fetch;
  globalThis.fetch = async (u, o) => (String(u).includes('SpeechSynthesizer') ? new Response(JSON.stringify({ code: 'InvalidApiKey', message: 'x' }), { status: 401 }) : good(u, o));
  const narrations = [STORY.shots[0].narration, '换一种说法讲这三步。', STORY.shots[2].narration];
  await assert.rejects(() => confirmAndRegister({ project_id: project.id, theme: 'pop', narrations }, {}));
  assert.equal(session.explainerDraft.shots[1].narration, narrations[1]);
  globalThis.fetch = good;
  const llm = seen.llm;
  const { video } = await confirmAndRegister({ project_id: project.id, theme: 'pop', narrations }, {});
  assert.ok(video.id);
  assert.equal(seen.llm, llm); // 改过的画面不用再花钱重做
  assert.equal(session.explainerDraft, null);
});

test('审查修复：质检卡住后换风格重试会重新渲染；相同口播只配一次音；聊天里确认也用卡片上改过的口播', async () => {
  const { project, previews } = await createExplainer({ brief: '介绍剪辑工具', seconds: 15 }, { session });
  showExplainerDraft(project, previews);
  const same = '同一句口号说两遍。';
  const put = await call('PUT', `/api/explainers/${project.id}/draft`, { narrations: [STORY.shots[0].narration, same, STORY.shots[2].narration] });
  assert.equal(put.status, 200);
  // 上一次渲染完、质检没做完
  const p = loadProject(project.id);
  p.shots[0].narration = STORY.shots[0].narration;
  p.shots[2].narration = same;
  const { saveProject } = await import('../server/explainer/project.js');
  saveProject(p);
  session.explainerDraft.shots[2].narration = same;
  const tts = seen.tts;
  const { project: done } = await confirmAndRegister({ project_id: project.id, theme: 'paper' }, {});
  assert.equal(done.shots[1].narration, same);
  assert.equal(done.shots[1].audio, done.shots[2].audio);
  assert.equal(seen.tts - tts, 2); // 三个镜头两句不同的话，只配两次
  await assert.rejects(() => editExplainer({ project_id: project.id, voice: '男' }, { session }), /没有「男」/);
  const stuck = { ...loadProject(project.id), status: 'rendered' };
  saveProject(stuck);
  const renders = seen.render;
  await confirmExplainer({ project_id: project.id, theme: 'pop' }, { session });
  assert.equal(seen.render, renders + 1);
});

test('二轮审查修复：聊天里说"开始吧"用卡片上选的风格和口播，只改点名的那句；清空的口播不会悄悄用回旧稿；确认时能换音色', async () => {
  const { project, previews } = await createExplainer({ brief: '介绍剪辑工具', seconds: 15 }, { session });
  showExplainerDraft(project, previews);
  const put = (narrations) => call('PUT', `/api/explainers/${project.id}/draft`, { theme: 'pop', narrations });
  await put([STORY.shots[0].narration, '  ', STORY.shots[2].narration]);
  await assert.rejects(() => confirmAndRegister({ project_id: project.id }, {}), /第 2 句口播不能为空/);
  await put(['卡片上改过的第一句。', STORY.shots[1].narration, STORY.shots[2].narration]);
  await assert.rejects(() => confirmAndRegister({ project_id: project.id, changes: [{ index: 9, narration: 'x' }] }, {}), /没有第 9 个/);
  const { project: done } = await confirmAndRegister({ project_id: project.id, changes: [{ index: 3, narration: '聊天里改的第三句。' }], voice: 'male' }, {});
  assert.equal(done.theme, 'pop');
  assert.equal(done.voice, 'male');
  assert.deepEqual(done.shots.map((x) => x.narration), ['卡片上改过的第一句。', STORY.shots[1].narration, '聊天里改的第三句。']);
  // 空的可选参数（模型常这么填）等于没传：音色不变，画面按新口播重做
  const tts = seen.tts;
  const { project: edited } = await editExplainer({ project_id: project.id, shot_index: 1, narration: '再改一次第一句。', params: {}, voice: '' }, { session });
  assert.equal(edited.voice, 'male');
  assert.equal(seen.tts, tts + 1);
});

test('只改一个镜头：只重画那一个，其余直接用上次的；换主题才整片重画', async () => {
  const { project } = await createExplainer({ brief: '介绍三步剪辑，做给新手看', direct: true, theme: 'paper' }, { session });
  seen.shots.length = 0;
  const r = await editExplainer({ project_id: project.id, shot_index: 2, params: { heading: '换个标题' } }, { session });
  assert.deepEqual(seen.shots, [1]);
  assert.equal(r.project.renderedShots, 1);
  assert.ok(Math.abs((await probe(r.videoPath)).duration - r.project.duration) < 0.1);
  await editExplainer({ project_id: project.id, sfx: 'off' }, { session }); // 只动声音，画面一个都不用重画
  assert.deepEqual(seen.shots, [1]);
  fs.rmSync(path.join(process.env.CLIP_WORKSPACE, 'cache', 'clips'), { recursive: true }); // 前面的测试画过同样的镜头
  await editExplainer({ project_id: project.id, theme: 'pop' }, { session });
  assert.deepEqual(seen.shots, [1, 3]);
});

test('用户说直接出片：不停在预览', async () => {
  const { videoPath, previews } = await createExplainer({ brief: '介绍剪辑工具', seconds: 15, direct: true, sfx: 'off' }, { session });
  assert.ok(fs.existsSync(videoPath));
  assert.equal(previews, undefined);
});

test('重置：版本、备注、预览、手动剪辑都清掉，素材和错字保留', async () => {
  const r = await call('POST', '/api/reset');
  assert.equal(r.status, 200);
  const st = (await call('GET', '/api/state')).data;
  assert.deepEqual([st.final, st.versions.list.length, st.explainerDraft, st.videos.length], [null, 0, null, 4]);
  assert.deepEqual([loadDraft(s1).doc.cutWords, loadDraft(s1).doc.fixes], [[], { 0: '各位好' }]);
});
