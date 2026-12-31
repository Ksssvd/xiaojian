// 实验模式（代码成片）：由 AI 自由编写确定性 Canvas/HTML 动画代码 → 7 条静态安全守门 → 沙箱离屏逐帧渲染 → 合成 MP4 与可离线打开的单文件 HTML。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE } from '../state.js';
import { run, ffmpegPath, probe } from '../media.js';
import { throwIfStopped, withTaskSignal } from '../task.js';
import { chat } from './llm.js';
import { extractJson, cleanNarration } from './validate.js';
import { synthesize, voiceStamp, VOICES } from './tts.js';
import { addCost, spent, syncCost } from './cost.js';
import { addBgm, renderStandaloneBgm, BGM_OPTIONS } from './bgm.js';
import { withProjectLock } from './pipeline.js';
import { getFrameRenderer, hasFrameRenderer, NO_RENDERER, SIZES } from './render.js';

export const CODEFILM_MIN_SEC = 5;
export const CODEFILM_MAX_SEC = 30;
const MAX_CODE_CHARS = 40_000;

const codefilmsRoot = () => path.join(WORKSPACE, 'codefilms');
export function codeFilmDir(id) {
  if (!/^[a-z0-9_-]{3,40}$/i.test(String(id || ''))) throw new Error(`代码成片项目编号不对：${id}`);
  return path.join(codefilmsRoot(), id);
}
export function newCodeFilmId() {
  return `cf_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
}
export function saveCodeFilm(p) {
  const dir = codeFilmDir(p.id);
  fs.mkdirSync(dir, { recursive: true });
  syncCost(dir, p);
  const file = path.join(dir, 'project.json');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2));
  fs.renameSync(tmp, file);
  fs.writeFileSync(path.join(dir, 'index.html'), buildStandaloneHtml(p));
}
export function loadCodeFilm(id) {
  const file = path.join(codeFilmDir(id), 'project.json');
  if (!fs.existsSync(file)) throw new Error(`找不到代码成片项目：${id}`);
  const p = JSON.parse(fs.readFileSync(file, 'utf-8'));
  p.cost = spent(codeFilmDir(id), p);
  return p;
}

// ---------- 静态 7 条确定性与安全守门（借鉴 OiiOii build.py 静态扫描） ----------
const BANNED_RULES = [
  { re: /\bMath\s*\.\s*random\s*\(/, reason: '禁止使用 Math.random()，请改用确定性伪随机 HLP.rng(seed)' },
  { re: /\b(?:Date\s*\.\s*now|new\s+Date|performance\s*\.\s*now)\b/, reason: '禁止使用系统时钟（Date / performance.now），请只根据参数 t 推进动画' },
  { re: /\b(?:setTimeout|setInterval|requestAnimationFrame)\s*\(/, reason: '禁止使用定时器或自循环（setTimeout/setInterval/requestAnimationFrame），由宿主逐帧调用 renderFrame(t, dur)' },
  { re: /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/, reason: '禁止发起网络请求' },
  { re: /https?:\/\//i, reason: '禁止引用外部网址或外链资源（所有图形用 Canvas/SVG/CSS 本地绘制）' },
  { re: /\b(?:new\s+Audio|AudioContext|webkitAudioContext)\b/, reason: '禁止在动画代码里播声音，配音和配乐由宿主混音' },
  { re: /\b(?:document\s*\.\s*cookie|localStorage|sessionStorage|window\s*\.\s*open|window\s*\.\s*parent|window\s*\.\s*top|eval\s*\(|new\s+Function|require\s*\(|import\s*\()/, reason: '禁止访问敏感浏览器接口或动态加载模块' },
  { re: /\.animate\s*\(|\.style\s*\.\s*(?:transition|animation)\b|@keyframes\b/, reason: '禁止 CSS / Web 动画（transition、animation、@keyframes、element.animate）：它们按真实时间播放，和逐帧渲染对不上，请在 renderFrame 里按 t 计算' },
];

/** 校验 AI 生成的代码：安全禁令 + 语法检查 + 必须声明 renderFrame(t, dur) */
export function validateCodeFilmCode(code, css = '') {
  const errors = [];
  const src = String(code || '').trim();
  const style = String(css || '');
  if (!src) return { ok: false, errors: ['code 为空'] };
  if (src.length > MAX_CODE_CHARS) errors.push(`代码超过 ${MAX_CODE_CHARS} 字符上限`);
  if (!/\bfunction\s+renderFrame\s*\(/.test(src) && !/\b(?:const|let|var)\s+renderFrame\s*=/.test(src)) {
    errors.push('必须定义 renderFrame(t, dur) 函数');
  }
  const combined = `${src}\n${style}`;
  for (const { re, reason } of BANNED_RULES) {
    if (re.test(combined)) errors.push(reason);
  }
  if (/\b(?:animation|transition)(?:-[a-z]+)*\s*:/i.test(style)) errors.push('css 里不要写 animation / transition：它们按真实时间播放，和逐帧渲染对不上，请在 renderFrame 里按 t 计算');
  if (/<\s*script/i.test(combined)) errors.push('代码里不要写 <script> 标签，直接写纯 JavaScript');
  if (!errors.length) {
    try {
      // 仅做语法编译检查，不执行
      new Function('ctx', 'W', 'H', 'dom', 'HLP', `"use strict";\n${src}`);
    } catch (err) {
      errors.push(`JavaScript 语法错误：${err.message}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 生成可双击直接用浏览器离线打开的单文件 HTML（带播放/暂停与进度拖动条） */
export function buildStandaloneHtml(p) {
  const [W, H] = SIZES[p.aspect] || SIZES['9:16'];
  const safeTitle = String(p.title || '小剪代码成片').replace(/[<>&"]/g, '');
  const safeCss = String(p.css || '').replace(/<\/style/gi, '<\\/style');
  const safeCode = JSON.stringify(p.code || '').replace(/</g, '\\u003c'); // 代码里写了 </script> 也不会提前结束
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src data:; font-src 'self'; connect-src 'none'; media-src 'none';" />
<title>${safeTitle} · 小剪代码成片</title>
<style>
  html, body { margin: 0; height: 100%; background: #111318; color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; font-family: "PingFang SC", -apple-system, sans-serif; }
  .frame { position: relative; width: min(92vw, calc(82vh * ${W} / ${H})); aspect-ratio: ${W} / ${H}; border-radius: 14px; overflow: hidden; box-shadow: 0 20px 60px rgba(0,0,0,.45); background: #000; }
  #stage { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px; transform-origin: 0 0; overflow: hidden; }
  #canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  #dom { position: absolute; inset: 0; pointer-events: none; }
  .bar { display: flex; align-items: center; gap: 10px; width: min(520px, 90vw); font-size: 13px; }
  .bar button { background: #fff; color: #111; border: none; border-radius: 8px; padding: 6px 14px; cursor: pointer; font-weight: 600; }
  .bar input { flex: 1; accent-color: #fff; }
  ${safeCss}
</style>
</head>
<body>
<div class="frame" id="frame"><div id="stage"><canvas id="canvas" width="${W}" height="${H}"></canvas><div id="dom"></div></div></div>
<div class="bar"><button id="play">暂停</button><input id="seek" type="range" min="0" max="${p.duration}" step="0.033" value="0" /><span id="clk">0.0s / ${p.duration}s</span></div>
<script>
const W = ${W}, H = ${H}, DUR = ${Number(p.duration) || 10};
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const lerp = (a, b, t) => a + (b - a) * clamp(t);
const easeOut = (t) => 1 - (1 - clamp(t)) ** 3;
const easeInOut = (t) => { const x = clamp(t); return x < 0.5 ? 4 * x * x * x : 1 - ((-2 * x + 2) ** 3) / 2; };
const easeOutBack = (t) => { const x = clamp(t); return 1 + 2.70158 * ((x - 1) ** 3) + 1.70158 * ((x - 1) ** 2); };
const spring = (t, k = 180, d = 22) => { if (t <= 0) return 0; const w = Math.sqrt(k), z = d / (2 * w); if (z >= 1) return 1 - (1 + w * t) * Math.exp(-w * t); const wd = w * Math.sqrt(1 - z * z); return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + (z / Math.sqrt(1 - z * z)) * Math.sin(wd * t)); };
const rng = (seed) => { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) | 0; let r = Math.imul(s ^ (s >>> 15), 1 | s); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; }; };
const roundRect = (c, x, y, w, h, r = 16) => { const rr = Math.min(r, w / 2, h / 2); c.beginPath(); c.moveTo(x + rr, y); c.arcTo(x + w, y, x + w, y + h, rr); c.arcTo(x + w, y + h, x, y + h, rr); c.arcTo(x, y + h, x, y, rr); c.arcTo(x, y, x + w, y, rr); c.closePath(); };
const wrapText = (c, text, x, y, maxW, lineH) => { const lines = []; let cur = ''; for (const ch of [...String(text || '')]) { if (ch === '\\n') { lines.push(cur); cur = ''; continue; } if (cur && c.measureText(cur + ch).width > maxW) { lines.push(cur); cur = ch; } else cur += ch; } if (cur) lines.push(cur); lines.forEach((l, i) => c.fillText(l, x, y + i * lineH)); return lines.length; };
const HLP = { clamp, lerp, easeOut, easeInOut, easeOutBack, spring, rng, roundRect, wrapText };
const frame = document.getElementById('frame'), stage = document.getElementById('stage');
const fit = () => { stage.style.transform = 'scale(' + (frame.clientWidth / W) + ')'; };
fit(); addEventListener('resize', fit);
const ctx = document.getElementById('canvas').getContext('2d'), dom = document.getElementById('dom');
const code = ${safeCode};
const renderFrame = new Function('ctx', 'W', 'H', 'dom', 'HLP', '"use strict";\\n' + code + '\\n;return renderFrame;')(ctx, W, H, dom, HLP);
let t = 0, playing = true, last = performance.now();
const seek = document.getElementById('seek'), clk = document.getElementById('clk'), btn = document.getElementById('play');
const draw = () => { ctx.save(); ctx.setTransform(1,0,0,1,0,0); ctx.globalAlpha = 1; ctx.clearRect(0,0,W,H); renderFrame(t, DUR); ctx.restore(); seek.value = t.toFixed(3); clk.textContent = t.toFixed(1) + 's / ' + DUR.toFixed(1) + 's'; };
btn.onclick = () => { playing = !playing; btn.textContent = playing ? '暂停' : '播放'; last = performance.now(); };
seek.oninput = () => { t = Number(seek.value); draw(); };
(function loop(now){ const dt = (now - last) / 1000; last = now; if (playing) { t = (t + dt) % DUR; draw(); } requestAnimationFrame(loop); })(last);
</script>
</body>
</html>`;
}

const CODE_FILM_SYSTEM = `你是"小剪·实验模式"的资深创意动效程序员（类似 LibTV 代码成片 / 即梦动效工作室）。
你要用纯 Canvas 2D JavaScript 写一段高质量、有设计感、绝不像枯燥 PPT 的动态图形（Motion Graphics）程序。

## 输出格式（只输出 JSON）
{"title":"标题","narration":"可选的简短口播旁白（不需要旁白可留空串）","bgm":"warm|tech|corporate|upbeat|off","css":"","code":"JavaScript 代码"}

## 运行环境与函数签名
宿主会向你的 code 注入 5 个变量：
- ctx：CanvasRenderingContext2D（画布尺寸 W × H，背景不透明请每帧第一行先铺满底色）
- W, H：画布像素宽高（如竖屏 1080×1920 或横屏 1920×1080）
- dom：覆盖在 Canvas 上的空 div（可忽略，推荐全部用 ctx 绘制最稳定）
- HLP：确定性辅助库：{ clamp, lerp, easeOut, easeInOut, easeOutBack, spring, rng(seed), roundRect(ctx,x,y,w,h,r), wrapText(ctx,text,x,y,maxW,lineH) }

你的 code 里**必须**定义 \`function renderFrame(t, dur)\`：
- \`t\` 是当前秒数（0 到 dur），\`dur\` 是总时长（秒）；
- 每一帧结果必须 100% 由 \`t\` 纯计算决定（无状态漂移、不依赖上一帧残留）；
- 一次性静态数据（如粒子初始坐标数组）可在 \`renderFrame\` 外面用 \`const rand = HLP.rng(42);\` 预生成。

## 严格禁令（命中会被直接拦截）
1. 严禁 Math.random()（必须用 HLP.rng(seed)）
2. 严禁 Date / performance.now / setTimeout / setInterval / requestAnimationFrame
3. 严禁 fetch / XMLHttpRequest / WebSocket / 任何 http:// 或 https:// 链接
4. 严禁 new Audio / AudioContext / cookie / localStorage / eval / import / require
5. 严禁 CSS 的 transition / animation / @keyframes 和 element.animate（它们不跟随 t）

## 视觉审美铁律
- 至少编排 3 个清晰幕次（开场强冲击 → 中段图形/数据/粒子/几何演绎 → 结尾品牌或金句定格 ≥1.5 秒），幕间用平滑缩放/擦除/位移衔接。
- 配色高级克制（深邃质感底色或杂志米白底色 + 1 个主强调色 + 微妙网格/光晕/动态几何层次）。
- 中文字体统一用 \`"PingFang SC", "Hiragino Sans GB", sans-serif\`；字号按 \`const u = Math.min(W, H) / 100;\` 自适应（主标题 8–12u，正文 4–5.5u），四周留足 8% 安全边距，底部若带口播字幕要给底部留 18% 空白；绝不让文字超出画布或重叠。
- 严禁编造需求里没给出的数字或出处。`;

function pickThemeForBgm(bgm) {
  if (bgm === 'tech') return 'night';
  if (bgm === 'corporate') return 'clean';
  if (bgm === 'upbeat') return 'pop';
  return 'paper';
}

/** 渲染并混音一条代码成片 */
async function renderAndMux(project, dir, { onStatus, signal }) {
  const [width, height] = SIZES[project.aspect] || SIZES['9:16'];
  let audioPath = null;
  let audioDur = 0;
  project.seconds ??= project.duration; // 目标时长。口播长了临时加长，改短后要能回来
  project.duration = project.seconds;

  if (project.narration) {
    onStatus('合成配音…');
    // 同一句、同一音色配过就直接用，不重复花钱
    const wavOf = (voice) => path.join(dir, `voice_${crypto.createHash('sha1').update(`${voice}|${project.narration}`).digest('hex').slice(0, 16)}.wav`);
    const oldWav = wavOf(project.voice); // 换配音模型以前配的，口播没变就照用
    const ttsWav = fs.existsSync(oldWav) ? oldWav : wavOf(voiceStamp(project.voice));
    audioDur = fs.existsSync(ttsWav) ? (await probe(ttsWav).catch(() => null))?.duration || 0 : 0;
    if (!(audioDur > 0.2)) {
      const res = await synthesize(project.narration, ttsWav, { voice: VOICES[project.voice] || VOICES.female, signal, onCost: (yuan) => addCost(dir, project, 'tts', yuan) });
      audioDur = res.duration;
    }
    project.audioDur = audioDur; // 导出字幕文件时用
    // 时长自动兜底，确保配音念完后结尾留白至少 1.2 秒
    project.duration = Math.max(project.duration, Math.ceil((audioDur + 1.5) * 10) / 10);
    const aligned = path.join(dir, 'narration.wav');
    await run(ffmpegPath(), [
      '-y', '-v', 'error', '-i', ttsWav,
      '-af', `adelay=250:all=1,apad=whole_dur=${project.duration.toFixed(3)},aresample=48000`,
      '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', aligned,
    ]);
    const withBgm = addBgm(aligned, { bgm: project.bgm || 'auto', theme: pickThemeForBgm(project.bgm) }, path.join(dir, 'mix_bgm.wav'));
    audioPath = withBgm.path;
    project.bgm_failed = !!withBgm.failed;
  } else if (project.bgm && project.bgm !== 'off') {
    const bgmRes = renderStandaloneBgm(project.bgm, pickThemeForBgm(project.bgm), project.duration, path.join(dir, 'bgm.wav'));
    audioPath = bgmRes?.path || null;
    project.bgm_failed = !!bgmRes?.failed;
  } else project.bgm_failed = false;

  const silentMp4 = path.join(dir, `raw_${Date.now()}.mp4`);
  const finalMp4 = path.join(dir, `final_${Date.now()}.mp4`);
  onStatus('沙箱试跑并逐帧渲染 0%…');
  await getFrameRenderer().renderCodeFilm({
    spec: {
      width, height, duration: project.duration, css: project.css || '', code: project.code,
      narration: project.narration || '', captions: !!project.narration, audioStart: 0.25, audioDur,
    },
    fps: 30,
    outPath: silentMp4,
    onProgress: (p) => onStatus(`渲染代码动画 ${Math.round(p * 100)}%…`),
    signal,
  });

  if (audioPath) {
    onStatus('合成音画…');
    await run(ffmpegPath(), [
      '-y', '-v', 'error', '-i', silentMp4, '-i', audioPath,
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', finalMp4,
    ]);
    fs.rmSync(silentMp4, { force: true });
  } else {
    fs.renameSync(silentMp4, finalMp4);
  }
  const info = await probe(finalMp4);
  project.duration = Math.round(info.duration * 100) / 100;
  project.output = path.basename(finalMp4);
  saveCodeFilm(project);
  // 成片会另外复制一份到剪辑目录，这里只留最新的
  for (const f of fs.readdirSync(dir)) if (/^(?:raw|final)_\d+\.mp4$/.test(f) && f !== project.output) fs.rmSync(path.join(dir, f), { force: true });
  return finalMp4;
}

/** 实验模式新建代码成片（最多自动纠错 2 轮） */
export async function createCodeFilm(args, { session, onStatus = () => {}, signal: given } = {}) {
  const signal = withTaskSignal(given); // 工具自带的信号只管超时，「停止」要另外接上
  if (!hasFrameRenderer()) throw new Error(NO_RENDERER);
  const brief = String(args.brief || '').trim().slice(0, 2000);
  if (!brief) throw new Error('请告诉我想做什么样的代码动画');
  const rawSec = Number(args.seconds);
  const seconds = Number.isFinite(rawSec) ? Math.min(CODEFILM_MAX_SEC, Math.max(CODEFILM_MIN_SEC, rawSec)) : 12;
  const aspect = args.aspect === '16:9' ? '16:9' : '9:16';
  const voice = args.voice === 'male' ? 'male' : 'female';
  const requestedBgm = Object.hasOwn(BGM_OPTIONS, args.bgm) ? args.bgm : 'auto';
  const [W, H] = SIZES[aspect];

  const messages = [
    { role: 'system', content: CODE_FILM_SYSTEM },
    {
      role: 'user',
      content: [
        `## 需求\n${brief}`,
        `## 规格\n- 画幅：${aspect}（${W} × ${H}）\n- 时长：${seconds} 秒`,
        args.with_narration === false
          ? '- 不需要口播旁白，narration 输出空字符串 ""，画面文字自己讲清楚'
          : `- 如适合口播，可写一段 ${Math.round(seconds * 3.5)} 字以内的精炼口播；若纯视觉/快闪更合适可留空串`,
      ].join('\n'),
    },
  ];

  const pid = newCodeFilmId();
  const dir = codeFilmDir(pid);
  fs.mkdirSync(dir, { recursive: true });
  const bill = { cost: { llm: 0, tts: 0 } };

  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    throwIfStopped(signal);
    onStatus(attempt === 0 ? 'AI 编写动画代码…' : `第 ${attempt} 次自动修复动画代码…`);
    const r = await chat({ messages, json: true, temperature: attempt === 0 ? 0.55 : 0.35, timeoutMs: 120_000, signal });
    addCost(dir, bill, 'llm', r.cost);
    const raw = extractJson(r.text);
    if (!raw || typeof raw.code !== 'string') {
      lastErr = '回复不是合法 JSON 或缺少 code 字段';
      messages.push({ role: 'assistant', content: r.text });
      messages.push({ role: 'user', content: `输出有误：${lastErr}。请按规定 JSON 格式重新输出完整结果。` });
      continue;
    }
    const check = validateCodeFilmCode(raw.code, raw.css);
    if (!check.ok) {
      lastErr = check.errors.join('；');
      messages.push({ role: 'assistant', content: r.text });
      messages.push({ role: 'user', content: `代码未通过安全与确定性检查：${lastErr}。请修复这些问题后重新输出完整 JSON。` });
      continue;
    }
    const bgm = requestedBgm !== 'auto' ? requestedBgm : (Object.hasOwn(BGM_OPTIONS, raw.bgm) ? raw.bgm : 'tech');
    const project = {
      id: pid,
      brief,
      title: String(raw.title || '代码成片').slice(0, 40),
      aspect,
      duration: seconds,
      voice,
      bgm,
      narration: args.with_narration === false ? '' : cleanNarration(raw.narration || '').slice(0, 140),
      css: String(raw.css || ''),
      code: raw.code,
      cost: bill.cost,
      retries: attempt,
      createdAt: new Date().toISOString(),
    };
    saveCodeFilm(project);
    try {
      const videoPath = await renderAndMux(project, dir, { onStatus, signal });
      return { project, videoPath };
    } catch (err) {
      if (err.code !== 'runtime_error' || attempt >= 2) throw err;
      lastErr = err.message;
      messages.push({ role: 'assistant', content: r.text });
      messages.push({ role: 'user', content: `代码在浏览器试跑报错：${lastErr}。请修复该运行时错误，重新输出完整 JSON。` });
    }
  }
  throw new Error(`实验模式代码成片连续 3 次未通过检查（${lastErr}），可以换个更具体的描述再试，或切回稳定模板模式`);
}

/** 在已有代码成片上继续对话修改代码或换配乐/音色 */
export function editCodeFilm(args, { finish, ...opts } = {}) {
  return withProjectLock(String(args.project_id), async () => { // AI 可能同时改两处，不排队会互相覆盖
    const before = loadCodeFilm(args.project_id);
    try {
      const done = await editCodeFilmNow(args, opts);
      return finish ? { ...done, video: await finish(done) } : done; // 成片登记不成也算没改成
    } catch (err) {
      if (JSON.stringify(loadCodeFilm(before.id)) !== JSON.stringify(before)) saveCodeFilm(before);
      throw err;
    }
  });
}

async function editCodeFilmNow(args, { session, onStatus = () => {}, signal: given } = {}) {
  const signal = withTaskSignal(given);
  if (!hasFrameRenderer()) throw new Error(NO_RENDERER);
  const project = loadCodeFilm(args.project_id);
  const dir = codeFilmDir(project.id);
  if (Object.hasOwn(BGM_OPTIONS, args.bgm)) project.bgm = args.bgm;
  if (Object.hasOwn(VOICES, args.voice)) project.voice = args.voice;

  const instruction = String(args.instruction || '').trim();
  if (!instruction) {
    const videoPath = await renderAndMux(project, dir, { onStatus, signal });
    return { project, videoPath };
  }

  const messages = [
    { role: 'system', content: CODE_FILM_SYSTEM },
    {
      role: 'user',
      content: `这是当前正在运行的代码成片：\n标题：${project.title}\n画幅：${project.aspect}，时长：${project.duration} 秒\n当前口播：${project.narration || '无'}\n当前 css：\n\`\`\`css\n${project.css || ''}\n\`\`\`\n当前代码：\n\`\`\`js\n${project.code}\n\`\`\`\n\n请按用户的修改要求迭代这份代码，输出完整 JSON：\n${instruction}`,
    },
  ];
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    throwIfStopped(signal);
    onStatus(attempt === 0 ? 'AI 修改动画代码…' : `第 ${attempt} 次修复修改后的代码…`);
    const r = await chat({ messages, json: true, temperature: 0.4, timeoutMs: 120_000, signal });
    addCost(dir, project, 'llm', r.cost);
    const raw = extractJson(r.text);
    const check = raw && typeof raw.code === 'string' ? validateCodeFilmCode(raw.code, raw.css) : { ok: false, errors: ['缺少 code 字段'] };
    if (!check.ok) {
      lastErr = check.errors.join('；');
      messages.push({ role: 'assistant', content: r.text });
      messages.push({ role: 'user', content: `代码检查未通过：${lastErr}。请修正后重新输出完整 JSON。` });
      continue;
    }
    const next = {
      ...project,
      title: raw.title ? String(raw.title).slice(0, 40) : project.title,
      narration: raw.narration !== undefined ? cleanNarration(raw.narration).slice(0, 140) : project.narration,
      css: raw.css ? String(raw.css) : project.css, // 模型常照格式示例留空，那不是要删掉样式
      code: raw.code,
    };
    try {
      const videoPath = await renderAndMux(next, dir, { onStatus, signal });
      return { project: next, videoPath };
    } catch (err) {
      if (err.code !== 'runtime_error' || attempt >= 2) throw err;
      lastErr = err.message;
      messages.push({ role: 'assistant', content: r.text });
      messages.push({ role: 'user', content: `修改后的代码试跑报错：${lastErr}。请修复后重新输出完整 JSON。` });
    }
  }
  throw new Error(`代码修改连续 3 次未通过检查（${lastErr}），已保留上一版成品`);
}
