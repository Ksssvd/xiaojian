// 第二轮审查（Codex）查出的问题：存盘和定稿、停止撤回、音轨、卡片数字、和模型对话。每条都按审查里的触发步骤来
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-r3-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.DASHSCOPE_API_KEY = 'sk-r3-dummy';
process.env.MODEL_ID = 'bailian:m';

const { session, setDraft } = await import('../server/state.js');
const editor = await import('../server/editor.js');
const library = await import('../server/library.js');
const edits = await import('../server/edits.js');
const inserts = await import('../server/inserts.js');
const task = await import('../server/task.js');
const { createClipTools } = await import('../server/tools.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const { saveProject, loadProject } = await import('../server/explainer/project.js');
const { ffmpegPath, probe, soundOf } = await import('../server/media.js');
const { loudnessEnvelope } = await import('../server/audioLevel.js');
const { renderSubs } = await import('../server/subs.js');
const { XiaojianProvider } = await import('../server/providerOptions.js');
const { prepareMessages, estimateTokens } = await import('../server/conversation.js');
const { emptyDoc } = await import('../web/edl.js');

const { loadDraft, saveDraft } = edits;
const exec = promisify(execFile);
const ff = (...a) => exec(ffmpegPath(), ['-y', '-v', 'error', ...a], { maxBuffer: 1 << 28, encoding: 'buffer' }).then((r) => r.stdout);
const tools = Object.fromEntries(createClipTools().map((t) => [t.name, t]));
const EDIT = path.join(process.env.CLIP_WORKSPACE, 'edit');
fs.mkdirSync(EDIT, { recursive: true });
const FINAL = path.join(EDIT, 'final.mp4');

const SRC = path.join(TMP, 'talk.mp4');
await ff('-f', 'lavfi', '-i', 'color=c=blue:s=180x320:r=30:d=16', '-f', 'lavfi', '-i', 'sine=f=300:d=16', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', SRC);
const LINES = ['利率是3.5%。', '效率提升35%。', '真的很省时间。', '大家快来试试。'];
const words = LINES.flatMap((t, k) => t.match(/[\d.]+%。?|[^\d。]。?/g).map((w, i) => ({ w, s: k * 4 + i * 0.3, e: k * 4 + i * 0.3 + 0.28 })));
const add = async (id, over = {}) => { const v = { id, kind: 'source', origin: 'import', name: id, path: SRC, url: '/x', status: 'ready', ...(await probe(SRC)), words, loud: { speech: [], blip: [] }, ...over }; session.videos.set(id, v); return v; };
const s1 = await add('s1');
session.srcCount = 1;
setFrameRenderer({
  inspect: async ({ times }) => times.map((time) => ({ time, issues: [] })),
  renderClips: async ({ composition, clips }) => {
    for (const c of clips) { const s = composition.shots[c.shot]; await ff('-f', 'lavfi', '-i', `color=c=red:s=${composition.width}x${composition.height}:r=30:d=${s.end - s.start}`, '-pix_fmt', 'yuv420p', c.outPath); }
    return { frames: 1 };
  },
});
const fake = (id, over = {}) => { const p = path.join(EDIT, `${id}.mp4`); fs.writeFileSync(p, id); const v = { id, kind: 'output', name: id, path: p, url: '/x', width: 2, height: 2, duration: 1, ...over }; session.videos.set(id, v); return v; };
const ofS1 = (cutWords) => ({ edit: { source_id: 's1', words_hash: edits.wordsHash(words), doc: { ...emptyDoc(), cutWords } } });
const full = () => { throw Object.assign(new Error('磁盘满'), { code: 'ENOSPC' }); };
/** 写到名字匹配的文件时假装磁盘满 */
const diskFull = async (t, name, match, fn) => { const real = fs[name]; const m = t.mock.method(fs, name, (...a) => (match(...a) ? full() : real.apply(fs, a))); try { return await fn(); } finally { m.mock.restore(); } };

test('停止：开始时文字稿还没读回来的素材，原来的手工稿和暂存稿都在', async () => {
  const s2 = await add('s2');
  saveDraft(s2, { ...emptyDoc(), cutWords: [1, 2] }, { baseId: 'v3', stash: [{ ...emptyDoc(), cutWords: [5] }] });
  s2.words = undefined; // 重启后还在转写
  const before = editor.markTurn();
  s2.words = words;
  saveDraft(s2, { ...emptyDoc(), cutWords: [7] }, { baseId: 'v9' });
  assert.equal(editor.undoTurn(before), true);
  const d = loadDraft(s2);
  assert.deepEqual([d.doc.cutWords, d.baseId, d.stash.map((x) => x.cutWords)], [[1, 2], 'v3', [[5]]]);
  // 用户自己趁这时改的错字不撤
  const again = editor.markTurn();
  saveDraft(s2, { ...d.doc, cutWords: [8] });
  saveDraft(s2, { ...d.doc, cutWords: [8], fixes: { 0: '改' } }, { byUser: true });
  editor.undoTurn(again);
  assert.deepEqual([loadDraft(s2).doc.cutWords, loadDraft(s2).doc.fixes], [[1, 2], { 0: '改' }]);
  session.videos.delete('s2');
});

test('强退后登记表比剪辑稿旧：新成片不会用上旧稿记着的编号', () => {
  saveDraft(s1, { ...emptyDoc(), cutWords: [1] }, { baseId: 'v41' });
  assert.equal(edits.lastBaseNumber(), 41);
  assert.match(fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf-8'), /session\.outCount = Math\.max\(session\.outCount, lastBaseNumber\(\)\)/);
  saveDraft(s1, emptyDoc(), { baseId: null });
});

test('定稿时任何一步存不下，版本、剪辑稿、登记表、成品文件全部回到原样', async (t) => {
  editor.commitVersion(fake('v10', ofS1([1])));
  const state = () => JSON.stringify([session.final, session.versions, session.versionIndex, loadDraft(s1), JSON.parse(fs.readFileSync(library.libraryFile(), 'utf-8')).final, fs.readFileSync(FINAL, 'utf-8')]);
  fake('v11', ofS1([2]));
  library.saveLibrary();
  const old = state();
  const v11 = session.videos.get('v11');
  const steps = [['copyFileSync', (_a, b) => b.endsWith('.bak')], ['writeFileSync', (f) => String(f).endsWith('s1.json.tmp')], ['writeFileSync', (f) => String(f).endsWith('library.json.tmp')], ['renameSync', (_a, b) => b === FINAL]];
  for (const [name, match] of steps) {
    await diskFull(t, name, match, () => assert.throws(() => editor.commitVersion(v11), (e) => e.code === 'disk_full'));
    assert.equal(state(), old, `${name} 失败后没有完全退回`);
  }
  editor.commitVersion(v11);
  assert.deepEqual([session.final.videoId, fs.readFileSync(FINAL, 'utf-8'), loadDraft(s1).doc.cutWords], ['v11', 'v11', [2]]);
  assert.deepEqual(fs.readdirSync(process.env.CLIP_WORKSPACE, { recursive: true }).filter((f) => /\.(bak|tmp)$/.test(f)), []);
});

test('重启时成品放不回去：大小一样也不会认错，版本留着，下次打开能恢复', async (t) => {
  const data = JSON.parse(JSON.stringify(library.serialize()));
  const keep = new Map(session.videos);
  fs.writeFileSync(FINAL, 'v10'); // 和 v11 一样大
  await diskFull(t, 'copyFileSync', (_a, b) => b.startsWith(FINAL), () => library.applyLibrary(data));
  assert.equal(session.final, null);
  assert.equal(session.versions[session.versionIndex].videoId, 'v11');
  const later = JSON.parse(JSON.stringify(library.serialize())); // 这时又存了一次
  library.applyLibrary(later);
  assert.deepEqual([session.final.videoId, fs.readFileSync(FINAL, 'utf-8')], ['v11', 'v11']);
  await diskFull(t, 'copyFileSync', (_a, b) => b.startsWith(FINAL), () => library.applyLibrary(later));
  assert.equal(session.final?.videoId, 'v11', '内容本来就对，照常显示');
  for (const [k, v] of keep) session.videos.set(k, v);
});

test('手动出片最后一步没存下来：重试时调色还在；动画预览卡片也还在', async (t) => {
  saveDraft(s1, emptyDoc(), { baseId: null });
  const { video } = await editor.applyColor(s1, { preset: 'bw_film' });
  editor.syncDraft(video);
  editor.commitVersion(video);
  saveDraft(s1, { ...loadDraft(s1).doc, cutWords: [0, 1, 2] }, { byUser: true });
  await diskFull(t, 'renameSync', (_a, b) => b === FINAL, () => assert.rejects(() => editor.keepOutputsOnSuccess(() => editor.renderDraft(s1)), (e) => e.code === 'disk_full'));
  assert.deepEqual([loadDraft(s1).baseId, loadDraft(s1).doc.cutWords, session.final.videoId], [video.id, [0, 1, 2], video.id]);
  const v = await editor.renderDraft(s1);
  assert.equal(v.recipe.color.preset, 'bw_film');
  assert.equal(loadDraft(s1).baseId, v.id);
  const src = fs.readFileSync(new URL('../server/tools.js', import.meta.url), 'utf-8');
  assert.ok(src.indexOf('onVideo(video);') < src.indexOf('if (draftOf()?.id === project.id) setDraft(null);'));
});

test('两条音轨、第一条没声音的录屏：转写、量音量、剪辑、字幕、调色、卡片都用有声音的那条', async () => {
  const mov = path.join(TMP, 'two.mov');
  await ff('-f', 'lavfi', '-i', 'color=c=blue:s=180x320:r=30:d=6', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(1900*t)|0.5*sin(1900*t):d=6', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', mov);
  assert.equal((await soundOf(mov)).map, '0:a:1');
  const s = await add('s4', { path: mov, ...(await probe(mov)), words: words.filter((w) => w.e < 6) });
  assert.ok(Math.max(...await loudnessEnvelope(mov)) > -20);
  const w = inserts.spokenWords(s);
  const cut = (await editor.trimSource(s, { cut: [{ start: 4, end: 4.58, text: '效率' }] })).video;
  const outs = [cut, (await editor.addSubtitles(s)).video, (await editor.applyColor(s, { preset: 'bw_film' })).video];
  for (const sfx of ['off', 'auto']) outs.push(await editor.setInserts(s, { theme: 'paper', sfx, items: [{ id: 'm', ...inserts.anchorOf(w[0], w[2]), template: 'keyword', params: { word: '好' }, layout: 'pip' }] }));
  await Promise.all(outs.map(async (v) => assert.ok(Math.max(...await loudnessEnvelope(v.path)) > -20, `${v.name} 没有声音`)));
  session.videos.delete('s4');
});

test('声音比画面晚开始：转写补上开头空白，旧的转写结果重做；普通视频的旧结果照用', async (t) => {
  const { WebSocketServer } = await import('ws');
  assert.ok(WebSocketServer);
  const late = path.join(TMP, 'late.mp4');
  await ff('-f', 'lavfi', '-i', 'color=c=blue:s=180x320:r=30:d=3', '-itsoffset', '1', '-f', 'lavfi', '-i', 'sine=f=300:d=2', '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', late);
  const [a, b] = [await soundOf(late), await soundOf(SRC)];
  assert.deepEqual([a.redo, b.redo], [true, false]);
  const env = await loudnessEnvelope(late);
  assert.ok(env[10] < -60 && env[30] > -30, '第 1 秒以后才有声音');
  const { transcribe, defaultCacheFile } = await import('../server/transcribe.js');
  const put = (f, w) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ words: [w] })); };
  put(defaultCacheFile(SRC), 'old');
  assert.deepEqual((await transcribe(SRC)).words, ['old']);
  put(defaultCacheFile(late), 'old');
  put(defaultCacheFile(late).replace('.words.json', '.v2.words.json'), 'new');
  assert.deepEqual((await transcribe(late)).words, ['new']);
  // 声音晚开始的素材直接加带音效的卡片，声音仍从第 1 秒开始
  const s = await add('s5', { path: late, ...(await probe(late)), words: words.filter((w) => w.e < 1.2) });
  const w = inserts.spokenWords(s);
  const v = await editor.setInserts(s, { theme: 'paper', sfx: 'off', items: [{ id: 'm', ...inserts.anchorOf(w[0], w.at(-1)), template: 'keyword', params: { word: '好' }, layout: 'full' }] });
  const out = await loudnessEnvelope(v.path);
  assert.ok(out[10] < -60 && out[30] > -30);
  session.videos.delete('s5');
});

test('动画刚做完、还没登记成片就点停止：动画项目也回到原来', () => {
  const proj = (theme) => ({ id: 'er3', theme, status: 'checked', shots: [] });
  fake('v70', { explainer: 'er3', snapshot: proj('paper') });
  saveProject(proj('paper'));
  const before = editor.markTurn();
  saveProject(proj('dark'));
  assert.equal(editor.undoTurn(before), true);
  assert.equal(loadProject('er3').theme, 'paper');
  assert.equal(editor.undoTurn(editor.markTurn()), false);
  session.videos.delete('v70');
  setDraft(null);
});

test('卡片数字：35% 不会对到 3.5%；改了数字再加字幕，旧数字的卡片不出现；只换布局也混不过去；全部删要说清楚', async () => {
  saveDraft(s1, emptyDoc(), { baseId: null });
  const card = { template: 'big_number', params: { value: '35%', label: '效率' }, layout: 'full' };
  const r = await tools.edit_visual.exec({ video_id: 's1', action: 'add', text: '35%', ...card }, {});
  assert.match(r.cards[0].spoken, /35%/);
  assert.ok(r.cards[0].start > 3.5, '要落在后面说 35% 的地方');
  await assert.rejects(() => tools.edit_visual.exec({ video_id: 's1', action: 'add', text: '5%', ...card }, {}), /找不到/);
  await assert.rejects(() => tools.edit_visual.exec({ video_id: r.video_id, action: 'remove' }, {}), /all=true/);
  const i = words.findIndex((w) => w.w.startsWith('35'));
  saveDraft(s1, { ...loadDraft(s1).doc, fixes: { [i]: '25%。' } });
  const sub = await tools.burn_subtitles.exec({ video_id: r.video_id }, {});
  assert.match(sub.cards_not_shown[0].reason, /数字/);
  assert.equal(session.videos.get(sub.video_id).cards, undefined);
  await assert.rejects(() => tools.edit_visual.exec({ video_id: sub.video_id, action: 'change', index: 1, layout: 'pip' }, {}), /数字/);
  // 别处也说过 35，但这张卡片对应的那句已经改了：同样不放
  saveDraft(s1, { ...loadDraft(s1).doc, fixes: { [i]: '25%。', [words.length - 1]: '试35。' } });
  assert.match(inserts.placeInserts(s1, session.videos.get(r.video_id).recipe.inserts.items).skipped[0].reason, /数字/);
  saveDraft(s1, { ...loadDraft(s1).doc, fixes: {} });
  const back = await tools.burn_subtitles.exec({ video_id: sub.video_id }, {});
  assert.equal(session.videos.get(back.video_id).cards.length, 1, '改回来卡片也回来');
});

test('画几百条字幕时点停止，马上停下', async () => {
  const list = Array.from({ length: 400 }, (_, i) => ({ w: `第${i}句。`, s: i, e: i + 0.8 }));
  const dir = path.join(TMP, 'many');
  const t = task.beginTask();
  setTimeout(() => task.stopTask(), 100);
  await assert.rejects(() => task.runInTask(() => renderSubs({ words: list, segments: [{ start: 0, end: 400, out_start: 0 }], duration: 400, video_w: 1080, video_h: 1920, out_dir: dir, style: {} }), t), (e) => e.stopped);
  assert.ok(fs.readdirSync(dir).length < 200);
  task.endTask();
});

// ---------- 和模型对话 ----------
let queue = [];
const seen = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    seen.push(JSON.parse(body));
    const act = queue.shift();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (act.empty) { const t = setInterval(() => res.write('data: {"choices":[{"delta":{"content":"","role":"assistant"}}]}\n\n'), 30); return res.on('close', () => clearInterval(t)); }
    for (const c of act.parts) res.write(`data: ${typeof c === 'string' ? JSON.stringify({ choices: [{ delta: { content: c } }] }) : c.raw || JSON.stringify(c)}\n\n`);
    if (act.cut) return setTimeout(() => res.destroy(), 20);
    res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(() => { server.close(); server.closeAllConnections(); }); // 中途失败也要关，不然整套测试一直不结束
const ask = async () => {
  const p = new XiaojianProvider({ apiKey: 'k', model: 'm', baseUrl: `http://127.0.0.1:${server.address().port}` }, { spec: 'bailian:m', retryWait: [5, 5], idleMs: 1000 });
  const out = [];
  for await (const c of p.stream([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], {})) out.push(c);
  return { text: out.map((c) => c.delta?.text || '').join(''), calls: out.filter((c) => c.content_block?.type === 'tool_use').map((c) => c.content_block.id), json: out.map((c) => c.delta?.partial_json || '').join('') };
};
const tool = (id, args) => ({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: 'edit_visual', arguments: args } }] } }] });

test('操作指令中间坏了一段就整次重来；一直发空包会当成断线', async () => {
  queue = [{ parts: [tool('a', '{"action":"remove"'), { raw: '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"argum' }, tool(undefined, '}')] }, { parts: [tool('b', '{"action":"remove","index":2}')] }];
  const r = await ask();
  assert.deepEqual([r.calls, r.json], [['b'], '{"action":"remove","index":2}']);
  const n = seen.length;
  queue = [{ empty: true }, { parts: ['好'] }];
  assert.equal((await ask()).text, '好');
  assert.equal(seen.length - n, 2);
});

test('断线重试后不重复说同一句；没有重复时另起一段，一个字不少', async () => {
  const run = async (...tries) => { queue = tries.map((parts, i) => ({ parts, cut: i < tries.length - 1 })); return (await ask()).text; };
  assert.equal(await run(['先删口头禅'], ['先删', '口头禅，再压停顿']), '先删口头禅，再压停顿');
  assert.equal(await run(['先看文字稿。接下来删口头禅'], ['接下来删口头禅，再压停顿']), '先看文字稿。接下来删口头禅，再压停顿');
  assert.equal(await run(['先看文字稿。'], ['已经', '剪好了']), '先看文字稿。…\n\n已经剪好了');
  assert.equal(await run(['先看文字稿。'], ['先看文字稿。']), '先看文字稿。');
  assert.equal(await run(['先删口头禅'], ['先删口'], ['先删口头禅，完成']), '先删口头禅，完成');
});

test('长对话收紧到最后一档：用户的话都在，总长不超；一轮做很多步也压得下来', () => {
  const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
  const long = (mid) => `${'这是背景介绍。'.repeat(125)}${mid}${'这是补充说明。'.repeat(125)}`;
  const step = (id, name, input, content) => [{ role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }];
  const list = [user(long('不要提公司名。')), { role: 'assistant', content: [{ type: 'text', text: '好' }] }, user(long('片尾保留关注我。')), { role: 'assistant', content: [{ type: 'text', text: '好' }] }, user('开始剪'), ...step('t0', 'read_transcript', { source_id: 's1' }, '0.20|这个 '.repeat(6000))];
  const a = prepareMessages(list, { soft: 6000, hard: 14000 });
  assert.match(JSON.stringify(a), /不要提公司名/);
  assert.match(JSON.stringify(a), /片尾保留关注我/);
  assert.ok(estimateTokens(a) < 15000, estimateTokens(a));
  const many = [...list, ...Array.from({ length: 8 }, (_, i) => step(`c${i}`, 'trim_speech', { cut: Array.from({ length: 60 }, (_x, k) => ({ start: k, end: k + 1, text: '这一句要删掉的话' })) }, { ok: true })).flat()];
  const b = prepareMessages(many, { soft: 6000, hard: 14000 });
  assert.ok(estimateTokens(b) < 15000, estimateTokens(b));
  assert.match(JSON.stringify(b), /不要提公司名[\s\S]*开始剪[\s\S]*不要重做/);
  assert.equal(JSON.stringify(b.at(-1)), JSON.stringify(many.at(-1)));
  const uses = new Set(b.flatMap((m) => m.content.filter((x) => x.type === 'tool_use').map((x) => x.id)));
  const results = b.flatMap((m) => m.content.filter((x) => x.type === 'tool_result').map((x) => x.tool_use_id));
  assert.deepEqual([...uses].sort(), results.sort());
});
