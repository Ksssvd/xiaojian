// 换配音模型：请求参数、念不好的符号、限流和没开通的提示、按 token 计费、旧动画不混声音
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-voice-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'ws');
process.env.DASHSCOPE_API_KEY = 'sk-test';
const { ffmpegPath, probe } = await import('../server/media.js');
const { synthesize, synthesizeAll, ttsText, ttsCost, voiceStamp, VOICES } = await import('../server/explainer/tts.js');
const { quickEditExplainer, editExplainer } = await import('../server/explainer/pipeline.js');
const { saveProject, loadProject, restoreSnapshot, projectDir } = await import('../server/explainer/project.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const film = await import('../server/explainer/codefilm.js');
const { explainFailure, explainApiError } = await import('../server/apiErrors.js');

const ff = (...a) => execFileSync(ffmpegPath(), ['-y', '-v', 'error', ...a], { maxBuffer: 1e8 });
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; fs.rmSync(TMP, { recursive: true, force: true }); });
let brokenFilm = false;
setFrameRenderer({
  inspect: async ({ times }) => times.map((time) => ({ time, issues: [] })),
  async renderClips({ composition, clips }) {
    for (const { shot, outPath } of clips) { const s = composition.shots[shot]; ff('-f', 'lavfi', '-i', 'testsrc2=s=108x192:r=30', '-frames:v', String(Math.round((s.end - s.start) * 30)), ...X264, outPath); }
    return { frames: 1 };
  },
  async renderCodeFilm({ spec, outPath }) { if (brokenFilm) throw new Error('画不出来'); ff('-f', 'lavfi', '-i', `color=c=red:s=90x160:r=30:d=${spec.duration}`, ...X264, outPath); },
});

const USAGE = { input_tokens: 54, output_tokens: 138, total_tokens: 192, characters: 101 };
// 1.5 秒声音 + 0.4 秒静音
const wav = ff('-f', 'lavfi', '-i', 'sine=f=300:d=1.5', '-af', 'apad=pad_dur=0.4', '-ar', '24000', '-f', 'wav', '-');
/** errors 里的先挨个返回，之后都成功 */
function fakeTts(errors = []) {
  const sent = [];
  globalThis.fetch = async (url, opt) => {
    if (!opt?.body) return new Response(wav);
    sent.push({ url: String(url), at: Date.now(), ...JSON.parse(opt.body) });
    const e = errors.shift();
    if (e) return new Response(JSON.stringify({ code: e[1], message: e[2] }), { status: e[0] });
    return new Response(JSON.stringify({ output: { audio: { url: 'http://wav/a.wav' } }, usage: USAGE }));
  };
  return sent;
}
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

test('念不好的符号：方括号不当语气指令，美元念得出来，不留公式符号', () => {
  assert.equal(ttsText('[laughing]看完再说'), 'laughing 看完再说');
  assert.equal(ttsText('原价 $1,299.5，现在 $20'), '原价 1,299.5美元，现在 20美元');
  assert.equal(ttsText('融了 $10亿，US$5 起'), '融了 10亿美元，5美元 起');
  assert.equal(ttsText('变量 $x$ 很大'), '变量 x 很大');
  assert.equal(ttsText('从 $5 涨到 $10，每月 $3/人'), '从 5美元 涨到 10美元，每月 3美元/人');
  assert.equal(ttsText('原价 $10，现价 $ 8'), '原价 10美元，现价 8美元');
  assert.equal(ttsText('原价 $ 10，现价 $ 8，再减 $ 1'), '原价 10美元，现价 8美元，再减 1美元');
  assert.equal(ttsText('甲款 $5 乙款 $ 6'), '甲款 5美元 乙款 6美元');
  assert.equal(ttsText('这个 US$5，那个 US$ 6'), '这个 5美元，那个 6美元');
});

test('公式里的 $ 不念成美元；分不清是不是金额也不加', () => {
  for (const [t, want] of [
    ['公式 $2+3=5$', '公式 2+3=5'], ['公式 $2 + 3 = 5$ 成立', '公式 2 + 3 = 5 成立'], ['质数有 $2，3，5$ 这些', '质数有 2，3，5 这些'],
    ['面积是 $2$ 倍', '面积是 2 倍'], ['公式 $2+3=5$ 3 次', '公式 2+3=5 3 次'], ['公式 $2+3=5$3次', '公式 2+3=53次'], ['公式 $ 2+3=5 $ 3 次', '公式 2+3=5 3 次'], ['重复 $2$ 3 次', '重复 2 3 次'], ['算 $2x+1', '算 2x+1'], ['设 $2 - 1', '设 2 - 1'], ['$3^2$ 等于九', '3^2 等于九'], ['约 $20-30', '约 20-30'], ['当 a=$5 时', '当 a=5 时'],
  ]) assert.equal(ttsText(t), want);
});

test('配音请求：新模型和配套音色；末尾静音剪掉，时长按说完算；按 token 计费；连续几句错开发', async () => {
  const sent = fakeTts();
  const items = [1, 2, 3].map((n) => ({ text: `第${n}句`, outPath: path.join(TMP, `${n}.wav`) }));
  const bills = [];
  const r = await synthesizeAll(items, { voice: VOICES.male, onCost: (yuan) => bills.push(yuan) });
  assert.ok(sent[0].url.endsWith('/services/audio/tts/SpeechSynthesizer'));
  assert.equal(sent[0].model, 'qwen-audio-3.1-tts-flash');
  assert.deepEqual(sent[0].input, { text: '第1句', voice: 'longanyang_v3.1', format: 'wav', sample_rate: 24000 });
  assert.ok(Math.abs(r[0].duration - 1.55) < 0.03, `${r[0].duration}`);
  assert.deepEqual(bills, Array(3).fill(ttsCost(USAGE)));
  assert.ok(sent[1].at - sent[0].at >= 380 && sent[2].at - sent[1].at >= 380);
  assert.deepEqual(fs.readdirSync(TMP).filter((f) => f.includes('.tmp')), []);
});

test('电脑卡了一下，前一句发晚了：后一句也往后排，仍然错开', async () => {
  const sent = fakeTts();
  await synthesize('先发一句', path.join(TMP, 'g0.wav')); // 下面三句都要排队
  const all = Promise.all([1, 2, 3].map((n) => synthesize(`第${n}句`, path.join(TMP, `g${n}.wav`))));
  await new Promise((r) => setTimeout(r, 0));
  for (const end = Date.now() + 700; Date.now() < end;); // 卡住 0.7 秒，前两句的时间都过了
  await all;
  const gaps = sent.slice(1).map((x, i) => x.at - sent[i].at);
  assert.ok(gaps.every((g) => g >= 380), gaps.join('、'));
});

test('限流会等一会儿再试；没开通、额度用完马上停下并说清怎么办', async () => {
  let sent = fakeTts([[429, 'Throttling.RateQuota', 'Requests rate limit exceeded']]);
  await synthesize('你好', path.join(TMP, 'r.wav'));
  assert.equal(sent.length, 2);
  assert.ok(sent[1].at - sent[0].at >= 3900);
  for (const [e, want] of [
    [[400, 'invalid_parameter_error', 'The product is not activated, please confirm that you have activated products and try again after activation.'], /没开通.*模型广场.*qwen-audio-3\.1-tts-flash/],
    [[403, 'Model.AccessDenied', 'Model access denied.'], /没开通该模型.*模型广场.*qwen-audio-3\.1-tts-flash/],
    [[403, 'AllocationQuota.FreeTierOnly', 'The free tier of the model has been exhausted.'], /免费额度用完了/],
    [[400, 'Arrearage', 'Access denied, please make sure your account is in good standing.'], /^配音失败：阿里百炼账号欠费了，到百炼控制台充值后再试$/],
  ]) {
    sent = fakeTts([e]);
    const err = await synthesize('你好', path.join(TMP, 'e.wav')).then(() => null, (x) => x);
    assert.match(explainFailure(err.message).text, want);
    assert.match(explainFailure(err.message, { guest: true }).text, /^暂时用不了，请联系发链接给你的人$/);
    assert.equal(sent.length, 1, '这类错误重试没用');
  }
});

/** 换模型以前做好的动画：配音文件名和项目里都没有模型信息 */
function oldAnim(id) {
  const shots = ['第一句话', '第二句话', '第三句话'].map((narration) => ({ narration, template: 'quote', params: { quote: narration }, audio: `audio/${sha(`female|${narration}`)}.wav`, audioDur: 1.5, audioText: narration }));
  const p = saveProject({ id, title: '旧动画', brief: '', aspect: '9:16', theme: 'paper', voice: 'female', sfx: 'off', bgm: 'off', status: 'checked', fixes: [], cost: { llm: 0, tts: 0, vl: 0 }, shots });
  for (const s of shots) fs.writeFileSync(path.join(projectDir(id), s.audio), wav);
  return p;
}
const session = { videos: new Map() };

test('旧动画只换风格：声音照旧，不花钱', async () => {
  const p = oldAnim('vold1');
  const sent = fakeTts();
  const { project } = await quickEditExplainer({ project_id: p.id, theme: 'night' }, { session });
  assert.equal(sent.length, 0);
  assert.deepEqual(project.shots.map((s) => s.audio), p.shots.map((s) => s.audio));
  assert.equal(project.revoiced, false);
});

test('旧动画只改一句：整片一起换成新声音，说清楚；之后再改只配那一句；旧配音还在，能退回', async () => {
  const p = oldAnim('vold2');
  let sent = fakeTts();
  const { project } = await quickEditExplainer({ project_id: p.id, shots: [{ index: 2, narration: '改过的一句' }] }, { session });
  assert.equal(sent.length, 3);
  assert.ok(sent.every((x) => x.input.voice === VOICES.female));
  assert.ok(project.shots.every((s) => s.audioVoice === voiceStamp('female')));
  assert.equal(project.revoiced, true);
  assert.match(project.fixes.join(), /整片一起换成了新配音/);
  assert.ok(Math.abs(project.cost.tts - 3 * ttsCost(USAGE)) < 1e-5);
  assert.ok(p.shots.every((s) => fs.existsSync(path.join(projectDir(p.id), s.audio))));
  sent = fakeTts();
  const again = await quickEditExplainer({ project_id: p.id, shots: [{ index: 1, narration: '再改一句' }] }, { session });
  assert.equal(sent.length, 1);
  assert.equal(again.project.revoiced, false);
  // 退回旧版再改同一句：配过的直接用，仍然整片一种声音
  saveProject(structuredClone(p));
  sent = fakeTts();
  const back = await quickEditExplainer({ project_id: p.id, shots: [{ index: 2, narration: '改过的一句' }] }, { session });
  assert.equal(sent.length, 0);
  assert.equal(new Set(back.project.shots.map((s) => s.audioVoice)).size, 1);
});

test('旧动画换音色：整片用新模型重配', async () => {
  const p = oldAnim('vold3');
  const sent = fakeTts();
  const { project } = await quickEditExplainer({ project_id: p.id, voice: 'male' }, { session });
  assert.deepEqual(sent.map((x) => x.input.voice), Array(3).fill(VOICES.male));
  assert.equal(project.revoiced, false, '本来就是用户要换声音，不用再解释');
});

test('旧代码成片：口播没变就用原来的配音，换音色才重配', async () => {
  const p = { id: film.newCodeFilmId(), title: '开场', aspect: '9:16', duration: 5, voice: 'female', bgm: 'off', narration: '旧口播', css: '', code: 'function renderFrame(t){}', cost: { llm: 0, tts: 0 } };
  film.saveCodeFilm(p);
  fs.writeFileSync(path.join(film.codeFilmDir(p.id), `voice_${sha('female|旧口播')}.wav`), wav);
  const sent = fakeTts();
  await film.editCodeFilm({ project_id: p.id, bgm: 'tech' }, { session });
  assert.equal(sent.length, 0);
  const { project, videoPath } = await film.editCodeFilm({ project_id: p.id, voice: 'male' }, { session });
  assert.deepEqual(sent.map((x) => x.input.voice), [VOICES.male]);
  assert.ok(project.cost.tts > 0);
  assert.equal((await probe(videoPath)).hasAudio, true);
});

/** 按句子和次数安排：plan(text) 返回 [状态码, 错误码]、毫秒数（多等一会儿再成功）或空（成功）；down(第几次下载) 返回下载的状态码 */
function fakeBilling({ plan = () => null, down = () => 200, chat } = {}) {
  const log = { made: [], downs: 0, paid: 0 };
  globalThis.fetch = async (url, opt = {}) => {
    if (String(url).endsWith('/chat/completions')) return new Response(JSON.stringify({ choices: [{ message: { content: chat } }], usage: { prompt_tokens: 1000, completion_tokens: 1000 } }));
    if (!opt.body) { const st = down(++log.downs); return new Response(st === 200 ? wav : 'x', { status: st }); }
    const { text } = JSON.parse(opt.body).input;
    log.made.push(text);
    const p = plan(text);
    if (Array.isArray(p)) return new Response(JSON.stringify({ code: p[1], message: 'x' }), { status: p[0] });
    if (p) await new Promise((resolve, reject) => { setTimeout(resolve, p); opt.signal?.addEventListener('abort', () => reject(opt.signal.reason)); });
    log.paid++;
    return new Response(JSON.stringify({ output: { audio: { url: `http://wav/${log.made.length}.wav` } }, usage: USAGE }));
  };
  return log;
}
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-5, `${msg || ''} ${a} 应为 ${b}`);
const ONE = ttsCost(USAGE);
const edit3 = [1, 2, 3].map((index) => ({ index, narration: `新的第${index}句` }));

test('声音下载失败只重试下载，不重新合成、不重复扣钱；一直下不来，下次接着下', async () => {
  const p = oldAnim('vdown1');
  let log = fakeBilling({ down: (n) => (n <= 3 ? 503 : 200) });
  await quickEditExplainer({ project_id: p.id, shots: [edit3[0]] }, { session });
  assert.equal(log.made.length, 3, '三句各合成一次');
  near(loadProject(p.id).cost.tts, 3 * ONE);

  const q = oldAnim('vdown2');
  log = fakeBilling({ down: () => 503 });
  await assert.rejects(quickEditExplainer({ project_id: q.id, shots: [edit3[0]] }, { session }), /下载/);
  const made = log.made.length;
  assert.equal(new Set(log.made).size, made, '同一句没有重新合成');
  near(loadProject(q.id).cost.tts, made * ONE, '下载没成也要记账');
  const again = fakeBilling();
  await quickEditExplainer({ project_id: q.id, shots: [edit3[0]] }, { session });
  assert.equal(made + again.made.length, 3, '付过钱的那几句直接接着下载');
  near(loadProject(q.id).cost.tts, 3 * ONE);
});

test('下载地址真的失效：只重新合成一次，两次都记账', async () => {
  const p = oldAnim('vgone');
  const log = fakeBilling({ down: () => 403 });
  await assert.rejects(quickEditExplainer({ project_id: p.id, shots: [edit3[0]] }, { session }), /下载/);
  const times = log.made.reduce((m, t) => ({ ...m, [t]: (m[t] || 0) + 1 }), {});
  assert.equal(Math.max(...Object.values(times)), 2);
  await new Promise((r) => setTimeout(r, 300));
  near(loadProject(p.id).cost.tts, log.paid * ONE);
});

test('有的镜头成功有的失败：花掉的不随失败和退回消失，再试也不重复算', async () => {
  const p = oldAnim('vpart');
  const first = fakeBilling({ plan: (t) => (t === '新的第3句' ? [401, 'InvalidApiKey'] : null) });
  await assert.rejects(quickEditExplainer({ project_id: p.id, shots: edit3 }, { session }), /API Key/);
  assert.equal(loadProject(p.id).shots[0].narration, '第一句话', '内容退回去了');
  near(loadProject(p.id).cost.tts, 2 * ONE);
  assert.equal(first.paid, 2);
  const again = fakeBilling();
  const { project } = await quickEditExplainer({ project_id: p.id, shots: edit3 }, { session });
  assert.equal(again.paid, 1);
  near(project.cost.tts, 3 * ONE);
  near(loadProject(p.id).cost.tts, 3 * ONE);
  restoreSnapshot(p); // 点「上一版」
  near(loadProject(p.id).cost.tts, 3 * ONE, '退回旧版');
});

test('合成到一半点停止：马上停下，这一句的钱照样记上', async () => {
  const p = oldAnim('vstop');
  const log = fakeBilling({ plan: () => 700 });
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 200);
  const t0 = Date.now();
  await assert.rejects(quickEditExplainer({ project_id: p.id, shots: [edit3[0]] }, { session, signal: ctrl.signal }));
  assert.ok(Date.now() - t0 < 600);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(log.made.length, 1);
  near(loadProject(p.id).cost.tts, ONE);
});

test('改画面花的模型费用：配音失败、画面不合格都不漏记', async () => {
  process.env.MODEL_ID = 'bailian:deepseek-v4.1-flash';
  const p = oldAnim('vllm');
  const change = { project_id: p.id, shot_index: 1, narration: '换一句话' };
  fakeBilling({ chat: '{"quote":"换一句话"}', plan: () => [401, 'InvalidApiKey'] });
  await assert.rejects(editExplainer(change, { session }), /API Key/);
  near(loadProject(p.id).cost.llm, 0.01);
  fakeBilling({ chat: '不是 JSON', plan: () => [401, 'InvalidApiKey'] });
  await assert.rejects(editExplainer(change, { session }), /API Key/);
  near(loadProject(p.id).cost.llm, 0.02);
});

test('代码成片：配完音却没画成，退回后费用还在，再试不重复算', async () => {
  const p = { id: film.newCodeFilmId(), title: '开场', aspect: '9:16', duration: 5, voice: 'female', bgm: 'off', narration: '新口播', css: '', code: 'function renderFrame(t){}', cost: { llm: 0.02, tts: 0 } };
  film.saveCodeFilm(p);
  const log = fakeBilling();
  brokenFilm = true;
  await assert.rejects(film.editCodeFilm({ project_id: p.id, bgm: 'off' }, { session }), /画不出来/);
  brokenFilm = false;
  near(film.loadCodeFilm(p.id).cost.tts, ONE);
  const { project } = await film.editCodeFilm({ project_id: p.id, bgm: 'off' }, { session });
  assert.equal(log.paid, 1);
  near(project.cost.tts, ONE);
  near(project.cost.llm, 0.02);
});

/** 硬盘满：名字对得上的文件都写不进去。返回恢复用的函数 */
function diskFull(re) {
  const real = fs.writeFileSync;
  fs.writeFileSync = (file, ...a) => { if (re.test(String(file))) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: 'ENOSPC' }); return real(file, ...a); };
  return () => { fs.writeFileSync = real; };
}

test('硬盘满：账和下载地址写不进去就停下说清楚，不再合成；腾出空间后补记，付过钱的那句接着用', async () => {
  const p = oldAnim('vfull');
  const change = { project_id: p.id, shots: [edit3[0]] };
  const log = fakeBilling();
  let restore = diskFull(/cost\.json|\.url/);
  try {
    await assert.rejects(quickEditExplainer(change, { session }), (e) => /硬盘空间不够/.test(explainFailure(e.message).text) && !/ENOSPC/.test(e.message));
    assert.equal(log.paid, 1, '写不进去还在接着合成');
    near(loadProject(p.id).cost.tts, ONE, '先记在内存里');
    await assert.rejects(quickEditExplainer(change, { session }), /硬盘空间不够/);
    assert.equal(log.paid, 1, '硬盘还满着就不能再花钱');
  } finally { restore(); }
  const { project } = await quickEditExplainer(change, { session });
  assert.equal(log.paid, 3, '三句一共只合成三次');
  near(project.cost.tts, 3 * ONE);
  near(JSON.parse(fs.readFileSync(path.join(projectDir(p.id), 'cost.json'), 'utf-8')).tts, 3 * ONE, '补记到硬盘');
});

test('硬盘满：声音文件存不下来，不重复下载也不重新合成；腾出空间后接着用', async () => {
  const log = fakeBilling();
  const out = path.join(TMP, 'full.wav');
  const restore = diskFull(/full\.wav\.\d+.*tmp$/);
  try { await assert.rejects(synthesize('你好', out), /硬盘空间不够/); } finally { restore(); }
  assert.deepEqual([log.paid, log.downs], [1, 1]);
  await synthesize('你好', out);
  assert.equal(log.paid, 1);
});

test('账能记、声音文件夹却进不去：只合成一次、只记一笔，说的是文件夹的问题；能写了接着用', async () => {
  const dir = path.join(TMP, 'locked');
  fs.mkdirSync(dir);
  const out = path.join(dir, 'a.wav');
  const log = fakeBilling();
  const pay = globalThis.fetch;
  globalThis.fetch = async (u, o) => { const r = await pay(u, o); if (o?.body) fs.chmodSync(dir, 0); return r; }; // 合成返回时文件夹已经进不去：写和删都报 EACCES
  let bills = 0;
  const onCost = () => { bills++; };
  try {
    for (let i = 0; i < 2; i++) await assert.rejects(synthesize('你好', out, { onCost }), (e) => e.fatal && /数据文件夹写不进去/.test(e.message));
    assert.deepEqual([log.paid, bills], [1, 1]);
  } finally { fs.chmodSync(dir, 0o755); }
  await synthesize('你好', out, { onCost });
  assert.deepEqual([log.paid, bills], [1, 1]);
  assert.deepEqual(fs.readdirSync(dir), ['a.wav']);
});

test('写入和清理同时失败：每一步都不再合成，报的是最初的原因；声音做好了，清理不掉不算失败', async () => {
  const rm = fs.rmSync;
  const mv = fs.renameSync;
  const boom = (code) => { throw Object.assign(new Error(`${code}: nope`), { code }); };
  const noClean = () => { fs.rmSync = (f, o) => (String(f).startsWith(TMP) ? boom('EACCES') : rm(f, o)); };
  for (const [name, broken] of [['c1', /c1\.wav\.url/], ['c2', /c2\.wav\.\d+.*tmp$/], ['c3', null]]) {
    const log = fakeBilling();
    let bills = 0;
    const restore = broken ? diskFull(broken) : () => {};
    noClean();
    if (!broken) fs.renameSync = (a, b) => (String(b).endsWith('c3.wav') ? boom('ENOSPC') : mv(a, b)); // 最后改名那一步
    try { await assert.rejects(synthesize('你好', path.join(TMP, `${name}.wav`), { onCost: () => { bills++; } }), /硬盘空间不够/, name); } finally { restore(); fs.rmSync = rm; fs.renameSync = mv; }
    assert.deepEqual([log.paid, bills], [1, 1], name);
  }
  const log = fakeBilling();
  noClean();
  try { assert.ok((await synthesize('你好', path.join(TMP, 'c4.wav'))).duration > 1); } finally { fs.rmSync = rm; }
  assert.equal(log.paid, 1);
  for (const f of fs.readdirSync(TMP)) if (/\.(tmp2?|url)$/.test(f)) rm(path.join(TMP, f));
});

test('账本写失败：下载地址照样留在硬盘上，重开小剪也能接着用', async () => {
  const out = path.join(TMP, 'ledger.wav');
  const log = fakeBilling();
  await assert.rejects(synthesize('你好', out, { onCost: () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); } }), /硬盘空间不够/);
  assert.equal(log.paid, 1);
  assert.equal(fs.readFileSync(`${out}.url`, 'utf-8'), 'http://wav/1.wav');
  const fresh = await import('../server/explainer/tts.js?reopened'); // 内存是空的，只能靠硬盘上的地址
  await fresh.synthesize('你好', out);
  assert.equal(log.paid, 1);
  assert.equal(fs.existsSync(`${out}.url`), false);
});

test('停止后马上再试同一句：等前一个请求，不另发；前一个没成才重新发', async () => {
  for (const [name, first, sent] of [['s1', null, 1], ['s2', [500, 'InternalError'], 2]]) {
    const out = path.join(TMP, `${name}.wav`);
    const ctrl = new AbortController();
    const log = fakeBilling({ plan: () => (log.made.length === 1 ? first : null) });
    const real = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = async (u, o) => { if (o?.body && !asked++) { ctrl.abort(); await new Promise((r) => setTimeout(r, 1000)); } return real(u, o); }; // 刚发出去就点停止，1 秒后才返回
    let bills = 0;
    const onCost = () => { bills++; };
    await assert.rejects(synthesize('你好', out, { onCost, signal: ctrl.signal }));
    assert.ok((await synthesize('你好', out, { onCost })).duration > 1);
    assert.deepEqual([log.paid, asked, bills], [1, sent, 1], name);
  }
});

test('连续停止两次，再换文字和音色：各配各的，不串声音；每句只付一次钱，换回来接着用', async () => {
  const p = oldAnim('vswitch');
  const log = fakeBilling();
  const real = globalThis.fetch;
  const asked = [];
  let ctrl = null;
  globalThis.fetch = async (u, o) => {
    if (o?.body) {
      const { voice, text } = JSON.parse(o.body).input;
      asked.push(`${voice}|${text}`);
      if (ctrl) { setTimeout(() => ctrl.abort(), 20); await new Promise((r) => setTimeout(r, 1500)); } // 刚发出去就点停止，过一会儿才返回
    }
    return real(u, o);
  };
  const edit = (narration, voice, signal) => quickEditExplainer({ project_id: p.id, voice, shots: [{ index: 1, narration }] }, { session, signal });
  ctrl = new AbortController();
  await assert.rejects(edit('甲句话', 'female', ctrl.signal));
  const second = new AbortController(); // 第一次的还没返回，又试一次、又停
  setTimeout(() => second.abort(), 100);
  await assert.rejects(edit('甲句话', 'female', second.signal));
  ctrl = null;
  const { project } = await edit('乙句话', 'male'); // 前面的还没返回，就换了文字和音色
  assert.equal(project.shots[0].narration, '乙句话');
  assert.equal(new Set(project.shots.map((s) => s.audioVoice)).size, 1);
  assert.match(project.shots[0].audioVoice, new RegExp(VOICES.male));
  assert.ok(asked.includes(`${VOICES.male}|乙句话`));
  await new Promise((r) => setTimeout(r, 1500));
  const back = await edit('甲句话', 'female');
  assert.match(back.project.shots[0].audioVoice, new RegExp(VOICES.female));
  assert.equal(asked.filter((x) => x === `${VOICES.female}|甲句话`).length, 1, '停过两次的那句也只合成一次');
  assert.equal(new Set(asked).size, asked.length, '没有一句重复付费');
  near(loadProject(p.id).cost.tts, log.paid * ONE);
});

test('硬盘满：写稿、分镜、实验模式花了钱记不下来，也马上停下，不再发付费请求；之后补记', async () => {
  const { createExplainer } = await import('../server/explainer/pipeline.js');
  const { settle } = await import('../server/explainer/cost.js');
  const story = JSON.stringify({ title: '片', theme: 'clean', shots: [{ narration: '第一句口播。', template: 'title', params: { title: '标题' } }, { narration: '第二句口播。', template: 'ending', params: { headline: '结尾' } }] });
  process.env.MODEL_ID = 'bailian:deepseek-v4.1-flash';
  let chats = 0;
  const serve = (content) => { chats = 0; fakeBilling({ chat: content }); const f = globalThis.fetch; globalThis.fetch = (u, o) => { if (String(u).endsWith('/chat/completions')) chats++; return f(u, o); }; };
  const p = { id: film.newCodeFilmId(), title: '开场', aspect: '9:16', duration: 5, voice: 'female', bgm: 'off', narration: '', css: '', code: 'function renderFrame(t){}', cost: { llm: 0, tts: 0 } };
  film.saveCodeFilm(p);
  const anim = oldAnim('vfull2');
  for (const [content, fn] of [
    [story, () => createExplainer({ brief: '介绍', seconds: 10, direct: true }, { session })],
    ['{}', () => film.createCodeFilm({ brief: '开场' }, { session })],
    ['{}', () => film.editCodeFilm({ project_id: p.id, instruction: '改一下' }, { session })],
    ['{"quote":"换"}', () => editExplainer({ project_id: anim.id, shot_index: 1, narration: '换' }, { session })],
  ]) {
    serve(content);
    const restore = diskFull(/cost\.json/);
    try {
      await assert.rejects(fn(), /硬盘空间不够/);
      assert.equal(chats, 1);
      await assert.rejects(fn(), /硬盘空间不够/);
      assert.equal(chats, 1, '记不下账就不再花钱');
    } finally { restore(); }
    settle(); // 腾出空间后补记，才轮到下一种
  }
  near(film.loadCodeFilm(p.id).cost.llm, 0.01);
});

test('服务商报错原文里带着 Key：界面和日志都看不到', () => {
  process.env.ARK_API_KEY = 'ark-plain-secret-value';
  for (const key of ['sk-abcdefghijklmnop1234', 'ark-plain-secret-value', '0f8fad5b-d9cb-469f-a165-70867728950e', 'Bearer abc.def-123456']) {
    const { message } = explainApiError(500, 'InternalError', `${'x'.repeat(90)} request with ${key} failed`);
    assert.ok(!message.includes(key.slice(0, 12)) && !message.includes(key.slice(-8)), message);
    assert.ok(!explainApiError(403, key, '').message.includes(key));
  }
  delete process.env.ARK_API_KEY;
});
