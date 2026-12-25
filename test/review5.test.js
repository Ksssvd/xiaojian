// 624c7f5 之后两份对抗审查查出的问题：每条都按报告里的触发步骤来。不联网，模型和渲染器用替身，剪辑用真 ffmpeg
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-r5-test-'));
Object.assign(process.env, {
  CLIP_WORKSPACE: path.join(TMP, 'workspace'), CLIP_CONFIG: path.join(TMP, 'config.json'), EXPORT_DIR: path.join(TMP, 'out'),
  XIAOJIAN_LOCAL_TOKEN: 'r5-tok', DASHSCOPE_API_KEY: 'sk-r5-dummy', MODEL_ID: 'bailian:m',
});
const { session, snapshot } = await import('../server/state.js');
const editor = await import('../server/editor.js');
const { loadDraft, saveDraft, resetDrafts, wordsHash, draftFile } = await import('../server/edits.js');
const { createClipTools, registerExplainerOutput, registerCodeFilmOutput, confirmAndRegister } = await import('../server/tools.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const { saveProject, loadProject } = await import('../server/explainer/project.js');
const film = await import('../server/explainer/codefilm.js');
const { ffmpegPath, probe, cutAndConcat } = await import('../server/media.js');
const { NO_SPEECH_MSG } = await import('../server/transcribe.js');
const { emptyDoc, compileEdl, edlDuration, sameCut } = await import('../web/edl.js');
const index = await import('../server/index.js');

const exec = promisify(execFile);
const ff = (...a) => exec(ffmpegPath(), ['-y', '-v', 'error', ...a], { maxBuffer: 1 << 28, encoding: 'buffer' }).then((r) => r.stdout);
const tools = Object.fromEntries(createClipTools().map((t) => [t.name, t]));
const EDIT = path.join(process.env.CLIP_WORKSPACE, 'edit');
fs.mkdirSync(EDIT, { recursive: true });
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
const make = async (name, d, ...v) => { const f = path.join(TMP, name); await ff('-f', 'lavfi', '-i', `${v[0] || 'testsrc2='}s=180x320:r=30:d=${d}`, '-f', 'lavfi', '-i', `sine=f=300:d=${d}`, ...X264, '-c:a', 'aac', f); return f; };
const SRC = await make('talk.mp4', 10);
const info = await probe(SRC);
// 0–1 秒说第一个词，8–9 秒说第二个词，中间是展示画面
const words = [{ w: '看', s: 0, e: 1 }, { w: '好了', s: 8, e: 9 }];
const source = (id, over = {}) => ({ id, kind: 'source', origin: 'import', name: `${id}.mp4`, path: SRC, url: `/api/media/${id}`, status: 'ready', ...info, words, loud: { speech: [], blip: [] }, ...over });
const EDITS = path.join(process.env.CLIP_WORKSPACE, 'edits');
const fresh = (...list) => {
  Object.assign(session, { final: null, versions: [], versionIndex: -1, chat: [], guestChat: [], explainerDraft: null, agentNotes: [], guest: false, busy: false });
  session.videos.clear();
  fs.rmSync(EDITS, { recursive: true, force: true });
  for (const v of list.length ? list : [source('s1')]) session.videos.set(v.id, v);
  session.srcCount = 9;
  return session.videos.get('s1');
};
const near = (a, b, tol = 0.12) => assert.ok(Math.abs(a - b) < tol, `${a} 应约等于 ${b}`);

const PORT = await index.startServer({ port: 0, host: '127.0.0.1' });
const realFetch = globalThis.fetch;
const own = { 'x-xiaojian-local': 'r5-tok' };
const call = async (m, u, b, headers = own) => {
  const form = b instanceof FormData;
  const r = await realFetch(`http://127.0.0.1:${PORT}${u}`, { method: m, headers: { ...headers, ...(form ? {} : { 'content-type': 'application/json' }) }, body: b === undefined ? undefined : form ? b : JSON.stringify(b) });
  return { status: r.status, data: await r.json() };
};
const idle = async () => { for (let i = 0; session.busy && i < 600; i++) await new Promise((r) => setTimeout(r, 50)); assert.equal(session.busy, false); };
after(async () => { globalThis.fetch = realFetch; await index.stopServer(); });

// 动画渲染替身：每个镜头一段纯色；配音返回 2 秒声音
setFrameRenderer({
  inspect: async ({ times }) => times.map((time) => ({ time, issues: [] })),
  async renderClips({ composition, fps = 30, clips }) {
    for (const { shot, outPath } of clips) { const s = composition.shots[shot]; await ff('-f', 'lavfi', '-i', `testsrc2=s=${composition.width}x${composition.height}:r=${fps}`, '-frames:v', String(Math.max(1, Math.round((s.end - s.start) * fps))), ...X264, outPath); }
    return { frames: 1 };
  },
  async renderCodeFilm({ spec, outPath }) { await ff('-f', 'lavfi', '-i', `color=c=red:s=90x160:r=30:d=${spec.duration}`, ...X264, outPath); },
});
globalThis.fetch = async (url) => {
  if (String(url).includes('/multimodal-generation/')) return new Response(JSON.stringify({ output: { audio: { url: 'http://wav/2' } } }));
  if (String(url).startsWith('http://wav/')) return new Response(await ff('-f', 'lavfi', '-i', 'sine=f=300', '-t', '2', '-f', 'wav', '-'));
  throw new Error(`没有替身：${url}`);
};
let n = 0;
/** 一条已经定稿的动画 */
async function anim(over = {}) {
  const id = `e5${n++}`;
  const p = saveProject({ id, title: '动画', brief: '', aspect: '9:16', theme: 'paper', voice: 'female', sfx: 'off', bgm: 'off', status: 'checked', fixes: [], cost: { llm: 0, tts: 0, vl: 0 }, shots: [{ narration: '原稿', template: 'quote', params: { quote: '甲乙' }, start: 0, end: 2, audioStart: 0, audioDur: 1 }], ...over });
  editor.commitVersion(await registerExplainerOutput(SRC, p));
  return p;
}
const quick = async (body) => { const r = await call('POST', '/api/explainer/quick-edit', body); assert.equal(r.status, 200, JSON.stringify(r.data)); await idle(); };
const said = () => session.chat.filter((c) => c.role !== 'note').at(-1);

// ---------- 按时间留的画面 ----------
test('点名留的无声画面：首剪、试看、改字、换字幕、AI 微调、调色、再剪、退回版本都一样长', async () => {
  const s1 = fresh();
  const trial = () => edlDuration(compileEdl(words, loadDraft(s1).doc, 10));
  const first = (await editor.cutSegments([{ source_id: 's1', start: 0, end: 5 }])).video;
  editor.commitVersion(first);
  near(first.duration, 5);
  near(trial(), 5);
  const d = loadDraft(s1);
  saveDraft(s1, { ...d.doc, fixes: { 0: '瞧' } }, { byUser: true });
  near((await editor.renderDraft(s1)).duration, 5);
  near((await editor.renderDraft(s1, { subtitle: true })).duration, 5);
  near((await editor.renderDraft(s1, { subtitleStyle: 'bold' })).duration, 5);
  const tight = await editor.trimSource(s1, { clean: true, maxPause: 0.4, pace: 'tight' });
  near(tight.video.duration, 5);
  assert.match(tight.warnings.join(), /点名/);
  editor.commitVersion((await editor.applyColor(tight.video, { preset: 'bw_film' })).video);
  near((await editor.renderDraft(s1)).duration, 5);
  const again = (await editor.cutSegments([{ source_id: session.final.videoId, start: 0, end: 4 }])).video;
  editor.commitVersion(again);
  near((await editor.renderDraft(s1, { subtitle: false })).duration, again.duration);
  editor.moveVersion(-1); editor.moveVersion(-1);
  near(trial(), 5);
  near((await editor.renderDraft(s1)).duration, 5);
});

test('点名留的无声画面：半秒以内的零头、纯无声的一段也照给的时间；一般的剪辑不受影响', async () => {
  const s1 = fresh();
  near((await editor.cutSegments([{ source_id: 's1', start: 0, end: 1.6 }])).video.duration, 1.6, 0.05);
  const silent = (await editor.cutSegments([{ source_id: 's1', start: 2, end: 6 }])).video;
  near(silent.duration, 4, 0.05);
  editor.commitVersion(silent);
  near((await editor.renderDraft(s1)).duration, 4, 0.05);
  // 删掉旁边的词：只少那个词，特意留的画面还在
  await editor.cutSegments([{ source_id: 's1', start: 0, end: 5 }]);
  const d = loadDraft(s1).doc;
  near(edlDuration(compileEdl(words, { ...d, cutWords: [0, 1] }, 10)), 4, 0.05);
  // 说完话留的一点尾巴不算：词删了就跟着没了，不会剩一闪而过的画面
  const tail = (await editor.cutSegments([{ source_id: 's1', start: 0, end: 1.25 }, { source_id: 's1', start: 8, end: 9 }])).video.edit.doc;
  assert.deepEqual(compileEdl(words, { ...tail, cutWords: [0] }, 10).map((s) => s.start > 7), [true]);
  // 有声停顿里点名要的那段照给，不扩成整段停顿
  s1.loud = { speech: [0], blip: [] };
  near((await editor.cutSegments([{ source_id: 's1', start: 0, end: 5 }])).video.duration, 5);
  s1.loud = { speech: [], blip: [] };
  const whole = await editor.trimSource(s1, { restore: [{ start: 8, end: 9, text: '好了' }] });
  assert.ok(whole.video.duration > 6);
});

test('以前剪的成片：稿子里没记下点名留的画面，打开时补上', async () => {
  const s1 = fresh();
  const v = (await editor.cutSegments([{ source_id: 's1', start: 0, end: 5 }])).video;
  delete v.edit.doc.keepSpans; delete v.edit.doc.pads;
  const raw = JSON.parse(fs.readFileSync(draftFile('s1'), 'utf-8'));
  delete raw.doc.keepSpans; delete raw.doc.pads;
  fs.writeFileSync(draftFile('s1'), JSON.stringify(raw));
  editor.fillSpans(s1);
  near(edlDuration(compileEdl(words, loadDraft(s1).doc, 10)), 5);
  assert.ok(sameCut(loadDraft(s1).doc, v.edit.doc)); // 不会显示成"有没出片的修改"
});

// ---------- 字幕只导出一半 ----------
test('多素材成片：有一条还在转写、转写失败或不在了，不导出也不烧半截字幕；没人说话的照常', async () => {
  const s2 = source('s2', { words: [{ w: '第二段', s: 0, e: 1 }] });
  fresh(source('s1'), s2);
  const v = (await editor.cutSegments([{ source_id: 's2', start: 0, end: 1.2 }, { source_id: 's1', start: 0, end: 1.2 }])).video;
  editor.commitVersion(v);
  assert.match(editor.finalSrt(), /第二段[\s\S]*看/);
  const broken = [[{ status: 'transcribing', words: undefined }, /s2\.mp4.*转写/], [{ status: 'error', error: '连不上网络服务', words: undefined }, /s2\.mp4/]];
  for (const [over, re] of broken) {
    session.videos.set('s2', { ...s2, ...over });
    assert.throws(() => editor.finalSrt(), re);
    await assert.rejects(editor.addSubtitles(v, {}), re);
    const r = await call('POST', '/api/export', { kind: 'srt' });
    assert.equal(r.status, 409);
    assert.match(r.data.error.message, re);
    assert.throws(() => editor.finalSrt({ published: true }), (e) => !e.message.includes('s2.mp4')); // 访客看不到素材名
  }
  session.videos.set('s2', { ...s2, status: 'error', error: NO_SPEECH_MSG, words: undefined });
  assert.match(editor.finalSrt(), /看/);
  session.videos.delete('s2');
  assert.throws(() => editor.finalSrt(), /找不到/);
});

// ---------- 定稿失败 ----------
test('分镜修改定稿没存下来：项目也退回，之后只改配乐不会带上失败的旁白', async () => {
  fresh();
  const p = await anim();
  const block = path.join(EDIT, 'final.mp4.tmp');
  fs.mkdirSync(block);
  await quick({ project_id: p.id, shots: [{ index: 1, narration: '失败的改稿' }] });
  fs.rmdirSync(block);
  assert.equal(said().role, 'error');
  assert.equal(loadProject(p.id).shots[0].narration, '原稿');
  await quick({ project_id: p.id, bgm: 'warm' });
  const cur = session.videos.get(session.final.videoId);
  assert.deepEqual([cur.snapshot.shots[0].narration, cur.snapshot.bgm], ['原稿', 'warm']);
  // 项目文件里已经混进了没出片的内容（旧版留下的）：从页面上看到的这一版改起
  const dirty = loadProject(p.id);
  dirty.shots[0].narration = '没出片的';
  saveProject(dirty);
  await quick({ project_id: p.id, bgm: 'tech' });
  assert.equal(session.videos.get(session.final.videoId).snapshot.shots[0].narration, '原稿');
});

test('AI 改动画、改代码成片，登记时存不下：项目退回原样', async () => {
  fresh();
  const p = await anim();
  const blockNext = (suffix) => { const d = path.join(EDIT, `v${session.outCount + 1}_${suffix}.mp4`); fs.mkdirSync(d); return d; };
  blockNext('anim');
  await assert.rejects(tools.edit_explainer.exec({ project_id: p.id, theme: 'night' }, {}));
  assert.equal(loadProject(p.id).theme, 'paper');
  const f = { id: film.newCodeFilmId(), title: '开场', aspect: '9:16', duration: 5, voice: 'female', bgm: 'off', narration: '', css: '', code: 'function renderFrame(t){}', cost: { llm: 0, tts: 0 } };
  film.saveCodeFilm(f);
  editor.commitVersion(await registerCodeFilmOutput(SRC, f));
  blockNext('code');
  await assert.rejects(tools.edit_code_film.exec({ project_id: f.id, bgm: 'tech' }, {}));
  assert.equal(film.loadCodeFilm(f.id).bgm, 'off');
});

// ---------- 重置 ----------
test('重置会话：没出片的删词、停顿、待找回稿都留着；已经出过片的稿子回到没剪；中途失败全部不动', async () => {
  const s1 = fresh(source('s1'), source('s2'));
  saveDraft(s1, { ...emptyDoc(), cutWords: [1], cutGaps: [-1], fixes: { 0: '改' } }, { stash: [{ ...emptyDoc(), cutWords: [0] }] });
  const s2 = session.videos.get('s2');
  editor.commitVersion((await editor.trimSource(s2, { cut: [{ start: 0, end: 1, text: '看' }] })).video);
  const rename = fs.renameSync;
  let k = 0;
  fs.renameSync = (a, b) => { if (/s\d\.json\.tmp$/.test(a) && ++k === 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return rename(a, b); };
  const before = [loadDraft(s1), loadDraft(s2)];
  try { assert.throws(() => resetDrafts([s1, s2])); } finally { fs.renameSync = rename; }
  assert.deepEqual([loadDraft(s1), loadDraft(s2)], before);
  assert.equal((await call('POST', '/api/reset')).status, 200);
  const a = loadDraft(s1);
  assert.deepEqual([a.doc.cutWords, a.doc.cutGaps, a.doc.fixes, a.baseId, a.stash.map((d) => d.cutWords)], [[1], [-1], { 0: '改' }, null, [[0]]]);
  assert.deepEqual([loadDraft(s2).doc.cutWords, loadDraft(s2).baseId], [[], null]);
  // 出过片又接着改、还没再出片的，整份留着
  editor.commitVersion((await editor.trimSource(s2, { cut: [{ start: 0, end: 1, text: '看' }] })).video);
  saveDraft(s2, { ...loadDraft(s2).doc, cutGaps: [0] }, { byUser: true });
  await call('POST', '/api/reset');
  assert.deepEqual([loadDraft(s2).doc.cutWords, loadDraft(s2).doc.cutGaps], [[0], [0]]);
});

// ---------- 导出 ----------
test('同一秒导出两次：两份都在，内容各是各的；字幕也一样', async () => {
  const s1 = fresh();
  const RealDate = Date;
  editor.commitVersion((await editor.trimSource(s1, { cut: [{ start: 0, end: 1, text: '看' }] })).video);
  globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [1798123654141])); } };
  try {
    const out = [];
    for (const kind of [undefined, 'srt']) for (let i = 0; i < 2; i++) {
      const r = await call('POST', '/api/export', { kind });
      out.push([r.data.path, fs.readFileSync(r.data.path)]);
      if (i === 0) fs.appendFileSync(path.join(EDIT, 'final.mp4'), 'x');
    }
    assert.equal(new Set(out.map((x) => x[0])).size, 4);
    for (const [f, body] of out) assert.ok(fs.readFileSync(f).equals(body), f);
  } finally { globalThis.Date = RealDate; }
});

// ---------- 配乐没加上 ----------
test('配乐读不出来：照样出片，但完成提示、分镜页和给 AI 的结果都说明没加上', async () => {
  fresh();
  const p = await anim();
  const read = fs.readFileSync;
  fs.readFileSync = (f, ...a) => { if (String(f).endsWith('corporate.m4a')) throw new Error('坏了'); return read(f, ...a); };
  try {
    await quick({ project_id: p.id, bgm: 'corporate' });
    assert.match(said().text, /配乐.*没.*加上/);
    assert.equal((await call('GET', '/api/explainer/current')).data.bgm_failed, true);
    const r = await tools.edit_explainer.exec({ project_id: p.id, theme: 'night' }, {});
    assert.match(JSON.stringify(r), /配乐.*没.*加上/);
    const f = { id: film.newCodeFilmId(), title: '开场', aspect: '9:16', duration: 5, voice: 'female', bgm: 'off', narration: '', css: '', code: 'function renderFrame(t){}', cost: { llm: 0, tts: 0 } };
    film.saveCodeFilm(f);
    assert.match(JSON.stringify(await tools.edit_code_film.exec({ project_id: f.id, bgm: 'corporate' }, {})), /配乐.*没.*加上/);
  } finally { fs.readFileSync = read; }
  await quick({ project_id: p.id, bgm: 'corporate' });
  assert.doesNotMatch(said().text, /没.*加上/);
  assert.equal((await call('GET', '/api/explainer/current')).data.bgm_failed, false);
});

// ---------- 带封面的音频 ----------
test('带封面图的音频算没有画面；视频文件带封面时用的是真正的画面', async () => {
  const cover = path.join(TMP, 'cover.png');
  await ff('-f', 'lavfi', '-i', 'color=c=red:s=300x300', '-frames:v', '1', cover);
  const mp3 = path.join(TMP, 'pod.mp3');
  await ff('-f', 'lavfi', '-i', 'sine=d=3', '-i', cover, '-map', '0:a', '-map', '1:v', '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic', mp3);
  const i = await probe(mp3);
  assert.deepEqual([i.width, i.height, i.hasAudio], [0, 0, true]);
  fresh(source('s1', { path: mp3, ...i }));
  await assert.rejects(editor.cutSegments([{ source_id: 's1', start: 0, end: 2 }]), /只有声音没有画面/);
  const blue = await make('blue.mp4', 3, 'color=c=blue:');
  const both = path.join(TMP, 'both.mp4');
  await ff('-i', cover, '-i', blue, '-map', '0:v', '-map', '1', '-c', 'copy', '-disposition:v:0', 'attached_pic', both);
  const b = await probe(both);
  assert.deepEqual([b.width, b.height], [180, 320]);
  const out = path.join(TMP, 'cutb.mp4');
  await cutAndConcat([{ path: both, start: 0.5, end: 1.5, hasAudio: true }], b, out, path.join(TMP, 'cutb'));
  const px = [...await ff('-ss', '0.5', '-i', out, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-')];
  assert.ok(px[2] > 200 && px[0] < 60, String(px));
  fresh(source('s1', { path: both, ...b }));
  assert.ok((await editor.applyColor(session.videos.get('s1'), { preset: 'neutral_punch' })).video.duration > 2.5);
});

// ---------- 网页版 ----------
test('界面能知道这里能不能做动画', () => {
  const was = session.canRender;
  setFrameRenderer(null);
  assert.equal(snapshot().canRender, false);
  setFrameRenderer({});
  assert.equal(snapshot({ guest: true }).canRender, true);
  session.canRender = was;
});

test('网页版上传：坏文件说清楚中文名，不连累好文件', async () => {
  fresh();
  const up = (...files) => { const fd = new FormData(); for (const [name, body] of files) fd.append('files', new Blob([body]), name); return call('POST', '/api/upload', fd, {}); };
  const one = await up(['坏文件.mp4', 'x']);
  assert.deepEqual([one.status, /坏文件\.mp4/.test(one.data.error.message)], [400, true]);
  const two = await up(['不是视频.txt', 'x']);
  assert.match(two.data.error.message, /不是视频\.txt/);
  assert.doesNotMatch(two.data.error.message, /\d{6}/);
  const silent = path.join(TMP, 'silent.mp4');
  await ff('-i', SRC, '-an', '-c', 'copy', silent);
  const mix = await up(['坏文件.mp4', 'x'], ['不是视频.txt', 'x'], ['好视频.mp4', fs.readFileSync(silent)]);
  assert.equal(mix.status, 200);
  assert.deepEqual([mix.data.videos.map((v) => v.name), mix.data.skipped.map((s) => s.name)], [['好视频.mp4'], ['坏文件.mp4', '不是视频.txt']]);
  assert.equal(fs.readdirSync(path.join(process.env.CLIP_WORKSPACE, 'uploads')).filter((f) => /坏文件|不是视频/.test(f)).length, 0);
});

test('转写没配好：素材卡片上的说明和对话里一致，访客和网页版不提「设置」，也不再说右上角', async () => {
  fresh();
  const keep = { ...process.env };
  const up = async (headers) => {
    const fd = new FormData();
    fd.append('files', new Blob([fs.readFileSync(await make(`v${n++}.mp4`, 1 + n / 10))]), '有声.mp4');
    const id = (await call('POST', '/api/upload', fd, headers)).data.videos[0].id;
    for (let i = 0; session.videos.get(id).status === 'transcribing' && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
    return session.videos.get(id).error;
  };
  try {
    delete process.env.DASHSCOPE_API_KEY;
    process.env.TRANSCRIBE_PROVIDER = 'cloud';
    process.env.PATH = '/nonexistent';
    const guest = await up({});
    assert.match(guest, /告诉给你链接的人/);
    delete process.env.XIAOJIAN_LOCAL_TOKEN;
    const mac = await up({});
    assert.match(mac, /「设置」/);
    assert.doesNotMatch(mac, /右上角/);
    delete process.env.CLIP_CONFIG;
    assert.match(await up({}), /\.env/);
  } finally { Object.assign(process.env, keep); }
});

test('访客拿主人的动画编号去改口播：只说找不到，不透露有几个镜头', async () => {
  fresh();
  const p = await anim();
  session.guest = true;
  try { await assert.rejects(confirmAndRegister({ project_id: p.id, changes: [{ index: 99, narration: 'x' }] }, {}), /^Error: 找不到动画项目/); } finally { session.guest = false; }
});
