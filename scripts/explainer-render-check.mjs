// 渲染检查：① 20 个模板连成一条视频（不配音），每个镜头抽一帧拼图，确认视频模式下每个模板都画出来了；
// ② 同一时刻渲两次静帧，逐字节比较，确认渲染可重复。
// 用法：npx electron scripts/explainer-render-check.mjs <输出目录> [主题] [9:16|16:9]
import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [outDir, theme = 'paper', aspect = '9:16'] = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.endsWith('.mjs'));
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  try {
    process.env.CLIP_WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-check-'));
    const server = await imp('server/index.js');
    const port = await server.startServer({ port: 0, host: '127.0.0.1' });
    const { createFrameRenderer } = await imp('desktop/frame-renderer.mjs');
    const { ffmpegPath } = await imp('server/media.js');
    const { TEMPLATES } = await imp('web/explainer/catalog.js');
    const r = createFrameRenderer(() => `http://127.0.0.1:${port}`, ffmpegPath);
    fs.mkdirSync(outDir, { recursive: true });
    const imgFile = path.join(outDir, 'sample.png');
    execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x960', '-frames:v', '1', imgFile]);
    const [w, h] = aspect === '16:9' ? [1920, 1080] : [1080, 1920];
    const D = 2.4;
    const composition = {
      width: w, height: h, theme, images: { s1: `data:image/png;base64,${fs.readFileSync(imgFile).toString('base64')}` },
      shots: TEMPLATES.map((t, i) => ({ template: t.id, params: t.example, start: i * D, end: (i + 1) * D, audioStart: 0.2, audioDur: 1.8, narration: `第${i + 1}个：${t.name}` })),
    };
    const t0 = Date.now();
    const video = path.join(outDir, 'all.mp4');
    const clips = TEMPLATES.map((_, shot) => ({ shot, outPath: path.join(outDir, `clip_${shot}.mp4`) }));
    const { frames } = await r.renderClips({ composition, fps: 30, clips });
    const list = path.join(outDir, 'clips.txt');
    fs.writeFileSync(list, clips.map((c) => `file '${path.resolve(c.outPath)}'\n`).join(''));
    execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', video]);
    console.log('video', frames, 'frames in', Date.now() - t0, 'ms');
    const seq = path.join(outDir, 'seq');
    fs.mkdirSync(seq, { recursive: true });
    TEMPLATES.forEach((_, i) => execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-ss', (i * D + D * 0.75).toFixed(3), '-i', video, '-frames:v', '1', path.join(seq, `${String(i).padStart(3, '0')}.png`)]));
    execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-framerate', '1', '-i', path.join(seq, '%03d.png'), '-vf', `scale=${aspect === '16:9' ? 480 : 270}:-1,tile=5x4:padding=6:color=0x222222`, '-frames:v', '1', path.join(outDir, 'video-frames.png')]);
    // 确定性：同一时刻渲两次
    const a = path.join(outDir, 'det_a.png');
    const b = path.join(outDir, 'det_b.png');
    await r.renderStills({ composition, times: [5 * D + 1.1], outPaths: [a] });
    await r.renderStills({ composition, times: [5 * D + 1.1], outPaths: [b] });
    const md5 = (f) => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');
    console.log('deterministic', md5(a) === md5(b));
    console.log('OK');
  } catch (err) {
    console.error('FAILED', err.stack || err.message);
    return app.exit(1);
  }
  app.quit();
});
