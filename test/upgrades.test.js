// 竞品启发升级项测试：批量窗口复用、质检双点抽检+自动缩放自愈、分镜微调台零模型费用直出与访客隔离
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-upg-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.XIAOJIAN_LOCAL_TOKEN = 'tok-upgrade-test';
process.env.DASHSCOPE_API_KEY = 'sk-upg-dummy';
process.env.MODEL_ID = 'bailian:m'; // 和上面的假 Key 配套；不写就用网页版默认的火山方舟，要看这台电脑有没有配它的 Key

const { session } = await import('../server/state.js');
const { ffmpegPath, probe } = await import('../server/media.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const { qaSamplePoints } = await import('../server/explainer/qa.js');
const { runPipeline, quickEditExplainer } = await import('../server/explainer/pipeline.js');
const { saveProject, loadProject, newProjectId, projectDir } = await import('../server/explainer/project.js');
const { registerExplainerOutput, registerCodeFilmOutput } = await import('../server/tools.js');
const { resolveBgmTrack, loadBgmPcm, mixBgmPcm, addBgm, renderStandaloneBgm } = await import('../server/explainer/bgm.js');
const { readWav, writeWav } = await import('../server/explainer/sfx.js');
const { validateCodeFilmCode, createCodeFilm, buildStandaloneHtml } = await import('../server/explainer/codefilm.js');
const { commitVersion } = await import('../server/editor.js');
const { fitCards } = await import('../server/inserts.js');
const { startServer, stopServer } = await import('../server/index.js');
const { defaultCacheFile } = await import('../server/transcribe.js');

const ff = (...a) => execFileSync(ffmpegPath(), ['-y', '-v', 'error', ...a], { maxBuffer: 1 << 28 });

function makeWav(file, dur = 1.5) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  ff('-f', 'lavfi', '-i', `sine=f=440:d=${dur}`, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', file);
}

test('双点版面抽检：常规镜头生成落位和末帧前两个时刻，极短镜头不重复', () => {
  const pts = qaSamplePoints([
    { start: 0, end: 4 },
    { start: 4, end: 4.3 },
  ]);
  assert.equal(pts.filter((p) => p.shot === 0).length, 2);
  assert.equal(pts.filter((p) => p.shot === 1).length, 1);
});

test('质检自愈闭环：第 2 镜文字出画时自动缩放到 0.86 且只重画该镜头，复查通过', async () => {
  const pid = newProjectId();
  const dir = projectDir(pid);
  makeWav(path.join(dir, 'audio', 's1.wav'), 2);
  makeWav(path.join(dir, 'audio', 's2.wav'), 2);

  const renderedShots = [];
  let inspectCalls = 0;
  setFrameRenderer({
    async renderClips({ composition, clips }) {
      for (const c of clips) {
        const s = composition.shots[c.shot];
        renderedShots.push({ shot: c.shot + 1, scale: s.scale || 1 });
        ff('-f', 'lavfi', '-i', `color=c=0x223344:s=160x280:r=30:d=${(s.end - s.start).toFixed(3)}`, '-pix_fmt', 'yuv420p', c.outPath);
      }
      return { frames: clips.length };
    },
    async inspect({ composition, times }) {
      inspectCalls++;
      return times.map((time) => {
        const idx = composition.shots.findIndex((s) => time >= s.start && time < s.end);
        const shot = composition.shots[idx < 0 ? composition.shots.length - 1 : idx];
        const tooFull = idx === 1 && (shot.scale || 1) >= 0.99;
        return { time, issues: tooFull ? [{ kind: 'out_of_frame', text: '测试溢出' }] : [] };
      });
    },
  });

  const proj = {
    id: pid,
    guest: false,
    brief: '测试自愈',
    seconds: 10,
    aspect: '9:16',
    theme: 'paper',
    voice: 'female',
    captions: true,
    sfx: 'off',
    title: '自愈测试',
    shots: [
      { id: 's1', narration: '第一句开场', template: 'title', params: { title: '开场' }, audio: 'audio/s1.wav', audioDur: 2, audioText: '第一句开场' },
      { id: 's2', narration: '第二句重点', template: 'quote', params: { quote: '这句内容偏长需要微调缩放' }, audio: 'audio/s2.wav', audioDur: 2, audioText: '第二句重点' },
    ],
    fixes: [],
    status: 'draft',
  };
  saveProject(proj);

  const { project } = await runPipeline(proj, {});
  assert.equal(project.qa.passed, true);
  assert.equal(project.qa.issues.length, 0);
  assert.equal(project.shots[0].scale, undefined, '正常镜头不缩放');
  assert.equal(project.shots[1].scale, 0.86, '问题镜头自动缩放到 0.86');
  assert.equal(inspectCalls, 2, '首轮检出问题，自愈后复查通过');
  assert.deepEqual(renderedShots, [
    { shot: 1, scale: 1 },
    { shot: 2, scale: 1 },
    { shot: 2, scale: 0.86 },
  ], '第二轮只重画第 2 镜，第 1 镜直接命中缓存');
  assert.ok(project.fixes.some((f) => f.includes('第 2 个镜头') && f.includes('自动微调缩放')));
});

test('fitCards 批量窗口复用：3 张卡片只调 1 次 inspectBatch，自动降级与丢弃正确', async () => {
  const srcPath = path.join(TMP, 'card-src.mp4');
  ff('-f', 'lavfi', '-i', 'color=c=0x112233:s=270x480:r=30:d=10', '-f', 'lavfi', '-i', 'sine=f=300:d=10', '-shortest', '-pix_fmt', 'yuv420p', srcPath);
  const v = {
    id: 's99', kind: 'source', origin: 'import', name: 'card.mp4', path: srcPath, url: '/api/media/s99',
    status: 'ready', ...(await probe(srcPath)),
    words: [{ w: '提升', s: 0.5, e: 0.9 }, { w: '35%', s: 0.9, e: 1.4 }],
  };
  session.videos.set(v.id, v);
  // 后面重启服务会重新取文字稿：备好现成结果，不去联网转写
  const cache = defaultCacheFile(srcPath);
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify({ language: 'zh', words: v.words }));

  let batchCalls = 0;
  let batchSize = 0;
  setFrameRenderer({
    async inspectBatch({ items }) {
      batchCalls++;
      batchSize = items.length;
      return items.map(({ composition }) => {
        const s = composition.shots[0];
        const isPip = composition.scale < 1;
        if (s.template === 'big_number') return [{ time: 3, issues: [] }];
        if (s.template === 'quote') return [{ time: 3, issues: isPip ? [{ kind: 'clipped', text: '满' }] : [] }];
        return [{ time: 3, issues: [{ kind: 'out_of_frame', text: '太大' }] }];
      });
    },
    async inspect() {
      throw new Error('支持 inspectBatch 时不应退回逐次 inspect');
    },
  });

  const cards = [
    { id: 'c1', source_id: v.id, word_a: 0, word_b: 1, template: 'big_number', params: { value: '35%', label: '提升' }, layout: 'pip' },
    { id: 'c2', source_id: v.id, word_a: 0, word_b: 1, template: 'quote', params: { quote: '小窗放不下但整屏放得下' }, layout: 'pip' },
    { id: 'c3', source_id: v.id, word_a: 0, word_b: 1, template: 'keyword', params: { word: '超宽', explain: '怎么都放不下' }, layout: 'full' },
  ];
  const { ok, dropped } = await fitCards(v, cards, 'clean');
  assert.equal(batchCalls, 1);
  assert.equal(batchSize, 5, '两张 pip 各测 2 种布局 + 一张 full 测 1 种布局 = 5 项一次测完');
  assert.deepEqual(ok.map((c) => [c.id, c.layout]), [['c1', 'pip'], ['c2', 'full']]);
  assert.deepEqual(dropped.map((c) => c.id), ['c3']);
});

test('分镜微调台：零大模型费用改画面文字只重画改动镜头，且访客不可越权查看/修改主人动画', async () => {
  const pid = newProjectId();
  const dir = projectDir(pid);
  makeWav(path.join(dir, 'audio', 'a1.wav'), 1.6);
  makeWav(path.join(dir, 'audio', 'a2.wav'), 1.6);

  const drawn = [];
  const okRenderer = {
    async renderClips({ composition, clips }) {
      for (const c of clips) {
        const s = composition.shots[c.shot];
        drawn.push(`${c.shot + 1}:${s.params.title || s.params.headline}`);
        ff('-f', 'lavfi', '-i', `color=c=0x334455:s=160x280:r=30:d=${(s.end - s.start).toFixed(3)}`, '-pix_fmt', 'yuv420p', c.outPath);
      }
      return { frames: clips.length };
    },
    async inspect({ times }) {
      return times.map((time) => ({ time, issues: [] }));
    },
  };
  setFrameRenderer(okRenderer);

  const proj = {
    id: pid, guest: false, brief: '介绍小剪', seconds: 10, aspect: '9:16', theme: 'paper', voice: 'female', captions: true, sfx: 'off', title: '小剪介绍',
    shots: [
      { id: 's1', narration: '一句开场', template: 'title', params: { title: '旧标题', subtitle: '副标' }, scale: 0.86, audio: 'audio/a1.wav', audioDur: 1.6, audioText: '一句开场' },
      { id: 's2', narration: '一句结尾', template: 'ending', params: { headline: '马上试试' }, audio: 'audio/a2.wav', audioDur: 1.6, audioText: '一句结尾' },
    ],
    fixes: [], status: 'draft',
  };
  saveProject(proj);

  const first = await runPipeline(proj, {});
  const v = await registerExplainerOutput(first.videoPath, first.project);
  commitVersion(v);
  drawn.length = 0;

  // 出片失败：没做成的改动不留在项目里，不会混进下一次
  setFrameRenderer({ async renderClips() { throw new Error('渲染坏了'); }, async inspect() { return []; } });
  await assert.rejects(() => quickEditExplainer({ project_id: pid, shots: [{ index: 1, textParams: { title: '没成的标题' } }] }, { session }), /渲染坏了/);
  assert.equal(loadProject(pid).shots[0].params.title, '旧标题');
  setFrameRenderer(okRenderer);

  // 只改第 1 镜的画面标题（口播未变）→ 不触发网络请求，只重画第 1 镜，并重置第 1 镜的 scale
  const prevFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('零大模型/零重配音时不该发起网络请求'); };
  try {
    const edited = await quickEditExplainer({
      project_id: pid,
      shots: [{ index: 1, textParams: { title: '新标题' } }],
    }, { session });
    assert.equal(edited.project.shots[0].params.title, '新标题');
    assert.equal(edited.project.shots[0].scale, undefined, '改字后清除旧缩放');
    assert.deepEqual(drawn, ['1:新标题'], '未改动的第 2 镜命中缓存不重画');
  } finally {
    globalThis.fetch = prevFetch;
  }

  // 验证 HTTP 接口与访客权限隔离
  const port = await startServer({ port: 0 });
  const base = `http://127.0.0.1:${port}`;
  try {
    const ownerRes = await fetch(`${base}/api/explainer/current`, { headers: { 'x-xiaojian-local': 'tok-upgrade-test' } });
    assert.equal(ownerRes.status, 200);
    const ownerData = await ownerRes.json();
    assert.equal(ownerData.active, true);
    assert.equal(ownerData.shots.length, 2);
    assert.ok(ownerData.shots[0].fields.some((f) => f.key === 'title' && f.label === '主标题'));

    const guestRead = await fetch(`${base}/api/explainer/current`);
    assert.equal(guestRead.status, 403);
    const guestReadBody = await guestRead.json();
    assert.equal(guestReadBody.error?.code, 'forbidden');

    const guestEdit = await fetch(`${base}/api/explainer/quick-edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: pid, theme: 'night' }),
    });
    assert.equal(guestEdit.status, 403);
    assert.equal((await guestEdit.json()).error?.code, 'forbidden');

    const badTheme = await fetch(`${base}/api/explainer/quick-edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-xiaojian-local': 'tok-upgrade-test' },
      body: JSON.stringify({ project_id: pid, theme: 'unknown_theme' }),
    });
    assert.equal(badTheme.status, 400);
    assert.equal((await badTheme.json()).error?.code, 'bad_theme');
  } finally {
    await stopServer();
  }
  assert.equal(loadProject(pid).shots[0].params.title, '新标题');
});

test('内置背景音乐：4 首曲目均可读取、自动按主题匹配、混音避让人声且不过载', async () => {
  assert.equal(resolveBgmTrack('auto', 'paper'), 'warm');
  assert.equal(resolveBgmTrack('auto', 'night'), 'tech');
  assert.equal(resolveBgmTrack('auto', 'clean'), 'corporate');
  assert.equal(resolveBgmTrack('auto', 'pop'), 'upbeat');
  assert.equal(resolveBgmTrack('off', 'paper'), null);

  for (const name of ['warm', 'tech', 'corporate', 'upbeat']) {
    const entry = loadBgmPcm(name);
    assert.ok(entry.samples.length > 48000 * 10, `${name} 长度过短`);
  }

  // 造一段 4 秒音轨：前 2 秒有说话声（正弦波），后 2 秒静音停顿
  const RATE = 48000;
  const pcm = new Int16Array(RATE * 4 * 2);
  for (let f = 0; f < RATE * 2; f++) {
    const s = Math.round(Math.sin(2 * Math.PI * 300 * (f / RATE)) * 0.4 * 32767);
    pcm[f * 2] = s;
    pcm[f * 2 + 1] = s;
  }
  const orig = Int16Array.from(pcm);
  const ok = mixBgmPcm(pcm, loadBgmPcm('warm'));
  assert.equal(ok, true);
  // 统计后半段静音处叠加的音乐均方根 > 前半段说话期间叠加的音乐均方根（确认自动避让生效）
  const rmsDiff = (fromSec, toSec) => {
    let sum = 0;
    const a = Math.round(fromSec * RATE) * 2;
    const b = Math.round(toSec * RATE) * 2;
    for (let i = a; i < b; i++) sum += ((pcm[i] - orig[i]) / 32768) ** 2;
    return Math.sqrt(sum / (b - a));
  };
  const underTalk = rmsDiff(0.9, 1.8);
  const inPause = rmsDiff(2.6, 3.1);
  assert.ok(inPause > underTalk * 1.4, `停顿处配乐(${inPause.toFixed(4)}) 应明显高于说话时(${underTalk.toFixed(4)})`);

  // 独立配乐文件生成与 addBgm 异常降级
  const solo = path.join(TMP, 'solo_bgm.wav');
  const r = renderStandaloneBgm('tech', 'night', 3, solo);
  assert.equal(r.track, 'tech');
  assert.ok(readWav(solo).length >= RATE * 3 * 2);
  assert.equal(addBgm(path.join(TMP, 'missing.wav'), { bgm: 'warm' }, path.join(TMP, 'out.wav')).track, null);
});

test('实验模式（代码成片）：7 条安全守门拦截禁品、出错自动重试并输出离线 HTML + 访客隔离', async () => {
  assert.equal(validateCodeFilmCode('function renderFrame(t, dur){ const r = Math.random(); }').ok, false);
  assert.equal(validateCodeFilmCode('function renderFrame(t, dur){ Date.now(); }').ok, false);
  assert.equal(validateCodeFilmCode('function renderFrame(t, dur){ setInterval(()=>{}, 10); }').ok, false);
  assert.equal(validateCodeFilmCode('function renderFrame(t, dur){ fetch("/api"); }').ok, false);
  assert.equal(validateCodeFilmCode('function renderFrame(t, dur){ const u = "https://a.com"; }').ok, false);
  assert.equal(validateCodeFilmCode('function renderFrame(t, dur){ new Audio(); }').ok, false);
  assert.equal(validateCodeFilmCode('function renderFrame(t, dur){ localStorage.getItem("x"); }').ok, false);
  assert.equal(validateCodeFilmCode('const x = 1;').ok, false);

  const goodCode = 'const rand = HLP.rng(7); function renderFrame(t, dur){ ctx.fillStyle = "#111"; ctx.fillRect(0, 0, W, H); }';
  assert.equal(validateCodeFilmCode(goodCode).ok, true);

  setFrameRenderer({
    async renderCodeFilm({ spec, outPath }) {
      ff('-f', 'lavfi', '-i', `color=c=0x112233:s=160x280:r=30:d=${spec.duration}`, '-pix_fmt', 'yuv420p', outPath);
      return { frames: 30 };
    },
  });

  // 模拟大模型第 1 次违规用 Math.random，第 2 次自动修好
  let llmCalls = 0;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    if (String(u).includes('/chat/completions')) {
      llmCalls++;
      const payload = llmCalls === 1
        ? { title: '坏代码', narration: '', bgm: 'tech', css: '', code: 'function renderFrame(t){ const x = Math.random(); }' }
        : { title: '科技发布', narration: '', bgm: 'tech', css: '', code: goodCode };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: {} }), { status: 200 });
    }
    return prevFetch(u, o);
  };
  let result;
  try {
    result = await createCodeFilm({ brief: '做一个科技开场', seconds: 6, aspect: '9:16', with_narration: false }, { session });
  } finally {
    globalThis.fetch = prevFetch;
  }

  assert.equal(llmCalls, 2, '违规代码触发自动重试 1 次后成功');
  assert.equal(result.project.retries, 1);
  assert.ok(fs.existsSync(result.videoPath));
  const info = await probe(result.videoPath);
  assert.equal(info.hasAudio, true, '无旁白代码成片自动混入背景音乐');
  assert.ok(buildStandaloneHtml(result.project).includes('Content-Security-Policy'));

  const v = await registerCodeFilmOutput(result.videoPath, result.project);
  commitVersion(v);

  const port = await startServer({ port: 0 });
  const base = `http://127.0.0.1:${port}`;
  try {
    const ownerRes = await fetch(`${base}/api/codefilm/current`, { headers: { 'x-xiaojian-local': 'tok-upgrade-test' } });
    assert.equal(ownerRes.status, 200);
    const body = await ownerRes.json();
    assert.equal(body.active, true);
    assert.equal(body.title, '科技发布');
    assert.ok(body.html.includes('renderFrame'));

    const guestRes = await fetch(`${base}/api/codefilm/current`);
    assert.equal(guestRes.status, 403);
    assert.equal((await guestRes.json()).error?.code, 'forbidden');
  } finally {
    await stopServer();
  }
});
