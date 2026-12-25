// 模板总览：每个模板用示例参数各渲一张静帧，拼成总览图，人工检查有没有裁切 / 遮挡。
// 用法：npx electron scripts/explainer-gallery.mjs <输出目录> [主题] [9:16|16:9] [时间点秒]
import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [outDir, theme = 'paper', aspect = '9:16', at = '2.6'] = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.endsWith('.mjs'));

// 渲染窗口一个个开关，别让 Electron "最后一个窗口关了就退出" 的默认行为中途退出
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  try {
    process.env.CLIP_WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-gallery-'));
    const server = await import(pathToFileURL(path.join(ROOT, 'server', 'index.js')).href);
    const port = await server.startServer({ port: 0, host: '127.0.0.1' });
    const { createFrameRenderer } = await import(pathToFileURL(path.join(ROOT, 'desktop', 'frame-renderer.mjs')).href);
    const { ffmpegPath } = await import(pathToFileURL(path.join(ROOT, 'server', 'media.js')).href);
    const { TEMPLATES } = await import(pathToFileURL(path.join(ROOT, 'web', 'explainer', 'catalog.js')).href);
    const renderer = createFrameRenderer(() => `http://127.0.0.1:${port}`, ffmpegPath);
    fs.mkdirSync(outDir, { recursive: true });
    // 示例图片：用 ffmpeg 生成一张测试图，转成 data URL
    const imgFile = path.join(outDir, 'sample.png');
    execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x960', '-frames:v', '1', imgFile]);
    const imgUrl = `data:image/png;base64,${fs.readFileSync(imgFile).toString('base64')}`;
    const [w, h] = aspect === '16:9' ? [1920, 1080] : [1080, 1920];
    const files = [];
    for (const t of TEMPLATES) {
      const composition = {
        width: w, height: h, theme, captions: true, images: { s1: imgUrl },
        shots: [{ template: t.id, params: t.example, start: 0, end: 4, audioDur: 4, narration: `这是「${t.name}」模板的字幕示例，第二段字幕` }],
      };
      const f = path.join(outDir, `${t.id}.png`);
      await renderer.renderStills({ composition, times: [Number(at)], outPaths: [f] });
      const [{ issues }] = await renderer.inspect({ composition, times: [Number(at)] });
      if (issues.length) console.log('LAYOUT', t.id, JSON.stringify(issues));
      files.push(f);
    }
    // 拼总览图：按顺序编号后用 ffmpeg 的 tile 滤镜拼成网格
    const cols = aspect === '16:9' ? 4 : 5;
    const rows = Math.ceil(files.length / cols);
    const seqDir = path.join(outDir, 'seq');
    fs.mkdirSync(seqDir, { recursive: true });
    files.forEach((f, i) => fs.copyFileSync(f, path.join(seqDir, `${String(i).padStart(3, '0')}.png`)));
    const sheet = path.join(outDir, `gallery-${theme}-${aspect.replace(':', 'x')}.png`);
    const scale = aspect === '16:9' ? 480 : 270;
    execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-framerate', '1', '-i', path.join(seqDir, '%03d.png'),
      '-vf', `scale=${scale}:-1,tile=${cols}x${rows}:padding=6:color=0x222222`, '-frames:v', '1', sheet]);
    console.log('OK', sheet);
  } catch (err) {
    console.error('FAILED', err.stack || err.message);
    return app.exit(1);
  }
  app.quit();
});
