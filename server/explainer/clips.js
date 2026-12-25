// 逐个镜头渲染，按内容存下来：内容没变的镜头直接用上次的，改一个镜头只重做那一个。
// 动画讲解视频和插在口播里的动画卡片共用。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, WORKSPACE } from '../state.js';
import { taskSignal } from '../task.js';

const FPS = 30;
const MAX_BYTES = 1024 ** 3; // 最多占 1 GB，超出时从最久没用的删起
const clipsDir = () => path.join(WORKSPACE, 'cache', 'clips');
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');

let look = null;
/** 画法本身的指纹：升级改了模板，旧的就不能再用 */
function lookHash() {
  look = look || sha(['player.html', 'templates.js', 'themes.js', 'kit.js', 'cues.js'].map((f) => fs.readFileSync(path.join(ROOT, 'web', 'explainer', f), 'utf-8')).join('\n'));
  return look;
}

function clipKey(comp, i) {
  const s = comp.shots[i];
  const image = s.params?.image ? comp.imageKeys?.[s.params.image] : null;
  return sha(JSON.stringify([
    lookHash(), comp.width, comp.height, comp.theme, comp.scale || 1, comp.box || null, image, i === 0, // 第一个镜头开头不淡入
    s.template, s.params, s.scale || 1, Math.round((s.end - s.start) * FPS), comp.captions === false ? null : [s.narration, s.audioStart, s.audioDur],
  ]));
}

function prune(keep) {
  const all = fs.readdirSync(clipsDir());
  // 以前强退留下的半成品。这次启动后写的不动：AI 可能同时在做另一条动画
  for (const f of all.filter((x) => x.endsWith('.part.mp4') && x.split('.')[1] !== String(process.pid))) fs.rmSync(path.join(clipsDir(), f), { force: true });
  const files = all.filter((f) => f.endsWith('.mp4') && !f.endsWith('.part.mp4')).map((f) => {
    const file = path.join(clipsDir(), f);
    const st = fs.statSync(file);
    return { file, size: st.size, at: st.mtimeMs };
  }).sort((a, b) => b.at - a.at);
  let used = 0;
  for (const f of files) {
    used += f.size;
    if (used > MAX_BYTES && !keep.has(f.file)) fs.rmSync(f.file, { force: true });
  }
}

/** 渲染一条合成里的全部镜头，返回 { files: 每个镜头的无声视频, rendered: 实际重新画了几个 } */
export async function renderShots(renderer, comp, { onProgress } = {}) {
  fs.mkdirSync(clipsDir(), { recursive: true });
  const files = comp.shots.map((_, i) => path.join(clipsDir(), `${clipKey(comp, i)}.mp4`));
  const todo = new Map();
  const now = new Date();
  files.forEach((file, shot) => {
    if (fs.existsSync(file)) fs.utimesSync(file, now, now);
    else if (!todo.has(file)) todo.set(file, { shot, outPath: `${file.slice(0, -4)}.${process.pid}.${Date.now()}.part.mp4` });
  });
  if (todo.size) {
    const jobs = [...todo.values()];
    try {
      await renderer.renderClips({ composition: comp, fps: FPS, clips: jobs, onProgress, signal: taskSignal() });
      for (const [file, j] of todo) fs.renameSync(j.outPath, file);
    } finally {
      for (const j of jobs) fs.rmSync(j.outPath, { force: true });
    }
    prune(new Set(files));
  }
  return { files, rendered: todo.size };
}
