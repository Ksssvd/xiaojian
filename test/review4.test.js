// 0.4.0 之后的全量审查查出的问题：每条都按审查里的触发步骤来。不联网，模型和渲染器用替身，剪辑用真 ffmpeg
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-r4-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.XIAOJIAN_LOCAL_TOKEN = 'r4-tok';
process.env.DASHSCOPE_API_KEY = 'sk-r4-dummy';
process.env.MODEL_ID = 'bailian:m';

const { session } = await import('../server/state.js');
const editor = await import('../server/editor.js');
const library = await import('../server/library.js');
const { loadDraft, wordsHash } = await import('../server/edits.js');
const task = await import('../server/task.js');
const { createClipTools, registerExplainerOutput, registerCodeFilmOutput, confirmAndRegister } = await import('../server/tools.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const { saveProject, loadProject } = await import('../server/explainer/project.js');
const film = await import('../server/explainer/codefilm.js');
const { renderShots } = await import('../server/explainer/clips.js');
const { cleanNarration } = await import('../server/explainer/validate.js');
const { ffmpegPath, probe, cutAndConcat } = await import('../server/media.js');
const { buildCaptions, renderSubs } = await import('../server/subs.js');
const { XiaojianProvider } = await import('../server/providerOptions.js');
const { prepareMessages } = await import('../server/conversation.js');
const { explainApiError, plainError, QUOTA_MSG, ARREARS_MSG } = await import('../server/apiErrors.js');
const { captionChunks, countUp } = await import('../web/explainer/kit.js');
const { emptyDoc } = await import('../web/edl.js');
const index = await import('../server/index.js');

const exec = promisify(execFile);
const ff = (...a) => exec(ffmpegPath(), ['-y', '-v', 'error', ...a], { maxBuffer: 1 << 28, encoding: 'buffer' }).then((r) => r.stdout);
const tools = Object.fromEntries(createClipTools().map((t) => [t.name, t]));
const EDIT = path.join(process.env.CLIP_WORKSPACE, 'edit');
fs.mkdirSync(EDIT, { recursive: true });
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];

const SRC = path.join(TMP, 'talk.mp4');
await ff('-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=30:d=20', '-f', 'lavfi', '-i', 'sine=f=300:d=20', ...X264, '-c:a', 'aac', SRC);
const info = await probe(SRC);
// 前 12 秒是空镜头，之后才说话
const words = [...'大家快来试试看'].map((w, i) => ({ w, s: 12 + i * 0.4, e: 12.3 + i * 0.4 }));
const s1 = { id: 's1', kind: 'source', origin: 'import', name: 'talk.mp4', path: SRC, url: '/x', status: 'ready', ...info, words, loud: { speech: [], blip: [] } };
const fresh = () => {
  Object.assign(session, { final: null, versions: [], versionIndex: -1, chat: [], explainerDraft: null, agentNotes: [] });
  session.videos.clear();
  session.videos.set('s1', s1);
  session.srcCount = 1;
};
fresh();
/** 某一刻的画面平均色 */
const rgb = async (f, t) => [...await ff('-ss', String(t), '-i', f, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-')];
const realFetch = globalThis.fetch;
after(async () => { globalThis.fetch = realFetch; await index.stopServer(); });

const CODE = 'function renderFrame(t, dur){ ctx.fillRect(0, 0, W, H); }';
let filmSpecs = [];
let onFilm = async () => {};
setFrameRenderer({
  inspect: async ({ times }) => times.map((time) => ({ time, issues: [] })),
  async renderCodeFilm({ spec, outPath, signal }) {
    filmSpecs.push(spec);
    await onFilm({ spec, outPath, signal });
    await ff('-f', 'lavfi', '-i', `color=c=red:s=90x160:r=30:d=${spec.duration}`, ...X264, outPath);
  },
});
/** 模型回复 replies 里的下一条；配音返回一段 sec 秒的声音 */
function fakeServices(replies, { sec = () => 2 } = {}) {
  const log = { chat: [], tts: 0 };
  globalThis.fetch = async (url, opt) => {
    if (String(url).endsWith('/chat/completions')) {
      log.chat.push(JSON.parse(opt.body));
      const r = replies.shift();
      return new Response(JSON.stringify({ choices: [{ message: { content: typeof r === 'string' ? r : JSON.stringify(r) } }], usage: {} }));
    }
    if (String(url).includes('/SpeechSynthesizer')) { log.tts++; return new Response(JSON.stringify({ output: { audio: { url: `http://wav/${sec(JSON.parse(opt.body).input.text)}` } } })); }
    return new Response(await ff('-f', 'lavfi', '-i', 'sine=f=300', '-t', String(url).split('/').pop(), '-f', 'wav', '-'));
  };
  return log;
}
const newFilm = (over = {}) => {
  const p = { id: film.newCodeFilmId(), title: '开场', aspect: '9:16', duration: 6, voice: 'female', bgm: 'off', narration: '', css: '', code: CODE, cost: { llm: 0, tts: 0 }, ...over };
  film.saveCodeFilm(p);
  return p;
};
const filmClip = path.join(TMP, 'film.mp4');
await ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=90x160:r=30:d=2', ...X264, filmClip);

test('代码成片：改完没定稿就停止，代码也退回原来；定稿存不下时同样退回', async (t) => {
  fresh();
  const p = newFilm({ title: '蓝' });
  editor.commitVersion(await registerCodeFilmOutput(filmClip, p));
  const before = editor.markTurn();
  film.saveCodeFilm({ ...p, title: '红' });
  await registerCodeFilmOutput(filmClip, { ...p, title: '红' });
  assert.equal(editor.undoTurn(before), true);
  assert.equal(film.loadCodeFilm(p.id).title, '蓝');

  film.saveCodeFilm({ ...p, title: '红' });
  editor.commitVersion(await registerCodeFilmOutput(filmClip, { ...p, title: '红' }));
  const real = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (f, ...a) => { if (String(f).includes('library.json')) throw new Error('ENOSPC'); return real(f, ...a); });
  assert.throws(() => editor.moveVersion(-1), /没有存下来/);
  t.mock.restoreAll();
  assert.equal(film.loadCodeFilm(p.id).title, '红', '成品没换，代码也不能换');
});

test('代码成片调色后仍是代码成片；动画、代码成片改内容重新出片后调色还在', async () => {
  fresh();
  const p = newFilm({ narration: '一句话。', audioDur: 1 });
  const v = await registerCodeFilmOutput(filmClip, p);
  editor.commitVersion(v);
  const { video } = await editor.applyColor(v, { preset: 'bw_film' });
  assert.equal(video.codefilm, p.id);
  editor.commitVersion(video);
  assert.equal(session.versions.at(-1).label, '实验·代码成片');
  assert.match(editor.finalSrt(), /一句话/);
  assert.equal((await registerCodeFilmOutput(filmClip, p)).recipe?.color?.preset, 'bw_film');

  const e = { id: 'eabc', shots: [{ narration: '你好', template: 'quote', params: {} }] };
  const a = await registerExplainerOutput(filmClip, e);
  editor.commitVersion((await editor.applyColor(a, { preset: 'cool_teal' })).video);
  const next = await registerExplainerOutput(filmClip, e);
  assert.equal(next.recipe?.color?.preset, 'cool_teal');
  assert.equal(next.explainer, 'eabc');
  assert.equal((await registerExplainerOutput(filmClip, { ...e, id: 'eother' })).recipe?.color, undefined, '新做的另一条动画不带');
});

test('只截取没人说话的一段：照给的时间剪，不丢画面也不报错；版本名是"剪辑"', async () => {
  fresh();
  const a = await editor.cutSegments([{ source_id: 's1', start: 0, end: 10 }]);
  assert.ok(Math.abs(a.video.duration - 10) < 0.1, `${a.video.duration}`);
  const b = await editor.cutSegments([{ source_id: 's1', start: 8, end: 14 }]);
  assert.ok(Math.abs(b.video.duration - 6) < 0.3, `${b.video.duration}`);
  assert.ok(b.video.map[0].start < 8.05);
  session.videos.set('s2', { ...s1, id: 's2', words: undefined });
  const c = await editor.cutSegments([{ source_id: 's2', start: 1, end: 2 }, { source_id: 's1', start: 12, end: 13 }]);
  editor.commitVersion(c.video);
  assert.equal(session.versions.at(-1).label, '剪辑');
  const whole = await editor.applyColor(session.videos.get('s2'), { preset: 'bw_film' });
  editor.commitVersion(whole.video);
  assert.equal(session.versions.at(-1).label, '调色');
});

test('拼接：纯声音素材用中文说明', async () => {
  fresh();
  session.videos.set('s3', { ...s1, id: 's3', width: 0, height: 0, words: undefined });
  await assert.rejects(editor.cutSegments([{ source_id: 's1', start: 12, end: 13 }, { source_id: 's3', start: 0, end: 1 }]), /s3 只有声音没有画面/);
});

test('剪切：声音比画面长时用最后一帧补满，后面的画面不提前；整段都在画面结束之后也一样', async () => {
  const long = path.join(TMP, 'long-audio.mp4');
  await ff('-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=30:d=5', '-f', 'lavfi', '-i', 'sine=f=300:d=8', ...X264, '-c:a', 'aac', long);
  const red = path.join(TMP, 'red.mp4');
  await ff('-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=300:d=2', ...X264, '-c:a', 'aac', red);
  const out = path.join(TMP, 'pad.mp4');
  for (const start of [0, 6]) {
    await cutAndConcat([{ path: long, start, end: 8, hasAudio: true }, { path: red, start: 0, end: 2, hasAudio: true }], { width: 160, height: 90, fps: 30 }, out, path.join(TMP, 'pad'));
    const at = 8 - start;
    assert.ok(Math.abs((await probe(out)).duration - at - 2) < 0.1);
    assert.ok((await rgb(out, at - 0.2))[2] > 180, '接口前还是蓝色');
    assert.ok((await rgb(out, at + 0.2))[0] > 180, '接口后才是红色');
  }
});

test('剪切：画面很久才变一次的录屏，片段开头用切点之前的那一帧', async () => {
  const vfr = path.join(TMP, 'vfr.mp4');
  // 0 秒黑、9 秒蓝、14 秒红，中间一帧都没有
  await ff('-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=1:d=16', '-vf', "drawbox=c=blue:t=fill:enable='between(t,9,13)',drawbox=c=red:t=fill:enable='gte(t,14)',select='eq(t,0)+eq(t,9)+eq(t,14)+eq(t,15)'", '-fps_mode', 'vfr', ...X264, vfr);
  const out = path.join(TMP, 'vfr-out.mp4');
  await cutAndConcat([{ path: vfr, start: 10, end: 15, hasAudio: false }], { width: 160, height: 90, fps: 30 }, out, path.join(TMP, 'v'));
  assert.ok(Math.abs((await probe(out)).duration - 5) < 0.05);
  assert.ok((await rgb(out, 0.5))[2] > 180, '10 秒时画面上是 9 秒那张');
  assert.ok((await rgb(out, 3.5))[2] > 180);
  assert.ok((await rgb(out, 4.5))[0] > 180);
});

test('剪切：高动态和普通视频混剪，统一成普通画面', async () => {
  const hdr = path.join(TMP, 'hdr.mp4');
  await ff('-f', 'lavfi', '-i', 'color=c=0x8090a0:s=160x90:r=30:d=2', ...X264, '-vf', 'setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc', hdr);
  assert.equal((await probe(hdr)).hdr, true, '素材本身要是高动态');
  const sdr = path.join(TMP, 'sdr.mp4');
  await ff('-f', 'lavfi', '-i', 'color=c=0x8090a0:s=160x90:r=30:d=2', ...X264, sdr);
  const out = path.join(TMP, 'mix.mp4');
  await cutAndConcat([hdr, sdr].map((p) => ({ path: p, start: 0, end: 1, hasAudio: false })), { width: 160, height: 90, fps: 30 }, out, path.join(TMP, 'h'));
  assert.equal((await probe(out)).hdr, undefined);
});

test('旧版导入的竖拍视频：重新打开后宽高改成转正后的', async () => {
  const flat = path.join(TMP, 'flat.mp4');
  await ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=1', ...X264, flat);
  const file = path.join(TMP, 'rot.mp4');
  await ff('-display_rotation', '90', '-i', flat, '-c', 'copy', file);
  fresh();
  session.videos.set('s1', { id: 's1', kind: 'source', origin: 'import', name: 'rot', path: file, url: '/x', duration: 1, width: 320, height: 180, fps: 30, hasAudio: false });
  library.saveLibrary();
  session.videos.clear();
  const real = fs.writeFileSync; // 磁盘满时也要打得开
  fs.writeFileSync = (f, ...a) => { if (String(f).includes('library.json')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return real(f, ...a); };
  let port;
  try { port = await index.startServer({ port: 0, host: '127.0.0.1' }); } finally { fs.writeFileSync = real; }
  const v = session.videos.get('s1');
  assert.deepEqual([v.width, v.height], [180, 320]);

  // 重置后，转写失败的素材仍然能重试
  session.videos.set('s9', { ...v, id: 's9', name: '断网.mp4', hasAudio: true, status: 'error', error: '连不上网络服务，请检查网络' });
  assert.equal((await realFetch(`http://127.0.0.1:${port}/api/reset`, { method: 'POST', headers: { 'x-xiaojian-local': 'r4-tok' } })).status, 200);
  assert.deepEqual(session.chat.filter((c) => c.role === 'error').map((c) => c.retry), [{ kind: 'transcribe', video: 's9' }]);
});

test('发给模型：上一句没成、接着说的话分成两段，不首尾相连', () => {
  const p = new XiaojianProvider({ apiKey: 'k', model: 'm', baseUrl: 'http://x' }, { spec: 'bailian:m' });
  const say = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
  const sent = (list, opt) => JSON.stringify(p.buildOpenAIMessages(prepareMessages(list, opt), '', 'text').filter((m) => m.role === 'user').map((m) => m.content));
  assert.match(sent([say('不要剪停顿'), say('加字幕')]), /不要剪停顿(\\n)+加字幕/);
  const long = [say('先剪一版'), { role: 'assistant', content: [{ type: 'text', text: '好'.repeat(9000) }] }, say('加字幕')];
  assert.match(sent(long, { soft: 100, hard: 2000 }), /\](\\n)+加字幕/);
});

test('报错翻译：每分钟用量限流不当成欠费，会自动重试；中文路径的系统报错不露原文；界面名称不隐去', () => {
  for (const [code, msg] of [['Throttling.AllocationQuota', 'Allocated quota exceeded, please increase your quota limit.'], ['insufficient_quota', 'You exceeded your current quota'], ['Throttling.RateQuota', 'Requests rate limit exceeded']]) {
    assert.equal(explainApiError(429, code, msg).fatal, false, code);
  }
  for (const [st, code, msg] of [[403, 'AllocationQuota.FreeTierOnly', ''], [429, 'Throttling.AllocationQuota', 'Free allocated quota exceeded.']]) assert.equal(explainApiError(st, code, msg).message, QUOTA_MSG, code);
  assert.equal(explainApiError(400, 'Arrearage', 'Access denied').message, ARREARS_MSG);
  assert.match(explainApiError(429, 'QuotaExceeded', 'Your account has exhausted its free trial quota', '火山方舟').message, /额度不足/);
  assert.match(explainApiError(403, 'AccountOverdueError', 'overdue', '火山方舟').message, /欠费/);
  assert.doesNotMatch(plainError("EACCES: permission denied, open '/Users/x/视频/口播.mp4'"), /EACCES|Users/);
  assert.equal(index.hideQuotes('请在「设置」里填写；原文是「我的隐私」'), '请在「设置」里填写；原文是「…」');
});

test('聊天里改的口播：预览卡片已经换成别的动画，也要用上', async () => {
  fresh();
  const p = saveProject({ id: 'eold1', brief: '讲咖啡', theme: 'paper', aspect: '9:16', voice: 'female', sfx: 'off', bgm: 'off', status: 'preview', fixes: [], shots: [{ id: 's1', narration: '第一句', template: 'quote', params: { quote: '一' } }, { id: 's2', narration: '第二句', template: 'quote', params: { quote: '二' } }] });
  session.explainerDraft = { id: 'enew1', shots: [{ narration: 'x' }] };
  fakeServices([{ params: { quote: '新的' } }]);
  const real = globalThis.fetch;
  globalThis.fetch = (u, o) => (String(u).includes('SpeechSynthesizer') ? Promise.resolve(new Response('{"code":"InvalidApiKey"}', { status: 401 })) : real(u, o));
  await assert.rejects(confirmAndRegister({ project_id: p.id, changes: [{ index: 2, narration: '改过的第二句' }] }, {}), /配音/);
  assert.deepEqual(loadProject(p.id).shots.map((s) => s.narration), ['第一句', '改过的第二句']);
  await assert.rejects(confirmAndRegister({ project_id: p.id, changes: [{ index: 9, narration: '没有' }] }, {}), /没有第 9 个镜头/);
});

test('加第一张卡片时顺手带了 index 也能加', async () => {
  fresh();
  fakeServices([]);
  await assert.rejects(tools.edit_visual.exec({ video_id: 's1', action: 'add', index: 1, text: '口播里没有的话' }), /找不到「口播里没有的话」/);
});

test('字幕：普通英文长单词不切成两条，放不下就缩小；特别长的拆开后不多空格', async () => {
  const at = (list) => list.map((w, i) => ({ w, s: i * 0.5, e: i * 0.5 + 0.4 }));
  const text = (list, preset) => buildCaptions(at(list), { video_w: 1080, video_h: 1920, duration: 20, style: { preset } }).map((c) => c.text);
  for (const preset of ['bold', 'pop']) assert.ok(text(['this', 'is', 'really', 'amazing', 'technology', 'for', 'everyone'], preset).some((t) => /\btechnology\b/.test(t)), preset);
  for (const w of ['internationalizations'.repeat(3), '1234567890123456789'.repeat(2)]) {
    const parts = text([w], 'classic');
    assert.equal(parts.join(''), w, '拆开后不多空格');
  }
  // 画出来不能超出画面
  const dir = path.join(TMP, 'caps');
  await renderSubs({ words: at(['technology']), segments: [{ start: 0, end: 1, out_start: 0 }], duration: 1, video_w: 1080, video_h: 1920, out_dir: dir, style: { preset: 'bold' } });
  const px = await ff('-i', path.join(dir, 'c0000.png'), '-vf', 'alphaextract,crop=20:1920:0:0,scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'gray', '-');
  assert.equal(px[0], 0);
});

test('两条动画同时渲染：先做完的不删另一条正在写的文件；以前强退留下的照样清', async () => {
  const comp = (n) => ({ width: 90, height: 160, theme: 'paper', shots: [{ template: 'quote', params: { quote: `q${n}` }, narration: '', start: 0, end: 1, audioStart: 0, audioDur: 0 }] });
  const dir = path.join(process.env.CLIP_WORKSPACE, 'cache', 'clips');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'old.1.1.part.mp4'), 'x');
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = { renderClips: async ({ clips }) => { for (const c of clips) fs.writeFileSync(c.outPath, 'slow'); await gate; } };
  const quick = { renderClips: async ({ clips }) => { for (const c of clips) fs.writeFileSync(c.outPath, 'quick'); } };
  const a = renderShots(slow, comp(1));
  await renderShots(quick, comp(2));
  release();
  assert.equal(fs.readFileSync((await a).files[0], 'utf-8'), 'slow');
  assert.ok(!fs.existsSync(path.join(dir, 'old.1.1.part.mp4')));
});

test('代码成片修改：样式不丢、不重复配音、口播改短后片子跟着变短、旧文件清掉', async () => {
  fresh();
  const p = newFilm({ css: '.a{color:red}' });
  const reply = (narration) => ({ title: '开场', narration, css: '', code: CODE });
  const log = fakeServices([reply('很长的口播'), reply('短')], { sec: (t) => (t === '短' ? 1 : 9) });
  const one = await film.editCodeFilm({ project_id: p.id, instruction: '加口播' }, { session });
  assert.match(log.chat[0].messages[1].content, /color:red/, '要把现有样式给模型看');
  assert.equal(one.project.css, '.a{color:red}');
  assert.ok(one.project.duration >= 10);
  const two = await film.editCodeFilm({ project_id: p.id, instruction: '口播短一点' }, { session });
  assert.ok(two.project.duration < 6.2, `${two.project.duration}`);
  assert.equal(log.tts, 2);
  await film.editCodeFilm({ project_id: p.id, bgm: 'off' }, { session });
  assert.equal(log.tts, 2, '口播没变不重新配音');
  assert.equal(fs.readdirSync(film.codeFilmDir(p.id)).filter((f) => f.endsWith('.mp4')).length, 1);
});

test('代码成片：同时改两处不互相覆盖；自动修复时把完整代码给模型', async () => {
  fresh();
  const p = newFilm();
  const long = `${CODE}\n// ${'注'.repeat(9000)}\nconst last = 1;`;
  const log = fakeServices([{ title: '改了标题', narration: '', css: '', code: long }, { title: '改了标题', narration: '', css: '', code: long }]);
  let bad = 1;
  onFilm = async () => { if (bad-- > 0) throw Object.assign(new Error('x is not defined'), { code: 'runtime_error' }); await new Promise((r) => setTimeout(r, 50)); };
  await Promise.all([film.editCodeFilm({ project_id: p.id, instruction: '改标题' }, { session }), film.editCodeFilm({ project_id: p.id, voice: 'male' }, { session })]);
  onFilm = async () => {};
  assert.ok(log.chat[1].messages.some((m) => m.role === 'assistant' && m.content.includes('const last')));
  const saved = film.loadCodeFilm(p.id);
  assert.deepEqual([saved.title, saved.voice], ['改了标题', 'male']);
});

test('代码成片渲染中点停止：渲染器马上收到停止信号', async () => {
  fresh();
  const p = newFilm();
  const now = task.beginTask();
  let got = false;
  onFilm = ({ signal }) => new Promise((ok, no) => { setTimeout(ok, 1500); signal?.addEventListener('abort', () => { got = true; no(signal.reason); }); setTimeout(() => task.stopTask(), 30); });
  // 工具自带的信号只管超时，和「停止」是两回事
  await assert.rejects(task.runInTask(() => film.editCodeFilm({ project_id: p.id, bgm: 'off' }, { session, signal: new AbortController().signal }), now), /停止/);
  onFilm = async () => {};
  task.endTask();
  assert.equal(got, true);
});

test('代码成片：离线网页里的代码不会被 </script> 截断；按真实时间播的 CSS 动画不放行', () => {
  const code = `${CODE}\nconst tag = '</script><b>';`;
  const html = film.buildStandaloneHtml({ title: 'x', aspect: '9:16', duration: 6, code });
  const body = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  new vm.Script(body);
  assert.equal(vm.runInNewContext(/const code = (.*);\n/.exec(body)[1]), code);
  for (const css of ['.a{animation: in 2s}', '.a{transition:all 1s}', '@keyframes in{}']) assert.equal(film.validateCodeFilmCode(CODE, css).ok, false, css);
  assert.equal(film.validateCodeFilmCode(`${CODE} dom.style.transition = 'all 1s';`).ok, false);
  assert.equal(film.validateCodeFilmCode(`${CODE} const scene = { transition: 0.5 };`, '.a{color:red}').ok, true, '普通变量名不误伤');
});

test('口播清洗：中文写法的停顿、镜头和配乐提示不念出来，正文括号照念', () => {
  for (const s of ['停顿两秒', '停顿一下', '停顿片刻', '停顿 2 秒', '镜头拉近', '配乐渐强', '音乐响起']) assert.equal(cleanNarration(`先别走（${s}）答案在后面`), '先别走答案在后面', s);
  for (const s of ['（提示词）', '（镜头别晃）', '（字幕组）', '（停车场）']) assert.ok(cleanNarration(`看${s}吧`).includes(s), s);
});

test('千分位数字：滚动时按整个数涨，字幕不从中间断开', () => {
  assert.equal(countUp('1,200元', 1), '1,200元');
  assert.equal(countUp('1,200元', 0), '0元');
  assert.equal(countUp('约12,345.6', 1), '约12,345.6');
  assert.equal(countUp('3.5倍', 1), '3.5倍');
  assert.deepEqual(captionChunks('每月省下1,200元', 15).map((c) => c.text), ['每月省下1,200元']);
  assert.deepEqual(captionChunks('早上8:30开始,很快', 15).map((c) => c.text), ['早上8:30开始', '很快']);
});
