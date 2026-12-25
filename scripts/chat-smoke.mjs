// 对话端到端冒烟：真导入、真转写、真模型、真渲染，照用户的用法一句一句发。
// 用法：npx electron scripts/chat-smoke.mjs <输出目录> <视频或图片,逗号分隔> "<第一句>" ["<第二句>"…]
// 文件填 - 表示不导入素材（做动画讲解）。
// 需要环境变量 DASHSCOPE_API_KEY（可用 node --env-file 的方式从 .env 取）。每句做完把当时的成品存成 turn1.mp4、turn2.mp4…
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });
const [outDir, files, ...lines] = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.endsWith('.mjs'));
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const wait = async (ok) => { while (!ok()) await new Promise((r) => setTimeout(r, 200)); };

app.setPath('userData', path.join(path.resolve(outDir), 'electron')); // 各跑各的，可以同时开几个
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  try {
    process.env.CLIP_WORKSPACE = path.join(path.resolve(outDir), 'workspace');
    process.env.CLIP_CONFIG = path.join(path.resolve(outDir), 'config.json');
    process.env.MODEL_ID = process.env.XIAOJIAN_MODEL_ID || 'bailian:deepseek-v4.1-flash';
    const server = await imp('server/index.js');
    const port = await server.startServer({ port: 0, host: '127.0.0.1' });
    const { setFrameRenderer } = await imp('server/explainer/render.js');
    const { ffmpegPath } = await imp('server/media.js');
    const { createFrameRenderer } = await imp('desktop/frame-renderer.mjs');
    setFrameRenderer(createFrameRenderer(() => `http://127.0.0.1:${port}`, ffmpegPath));
    const { session } = await imp('server/state.js');
    if (files !== '-' && ![...session.videos.values()].length) await server.importPaths(files.split(',').map((f) => path.resolve(f)));
    await wait(() => [...session.videos.values()].every((v) => v.status !== 'transcribing'));
    for (const [i, message] of lines.entries()) {
      const from = session.chat.length;
      const t0 = Date.now();
      const r = await fetch(`http://127.0.0.1:${port}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) });
      if (!r.ok) throw new Error(await r.text());
      await wait(() => !session.busy);
      console.log(`\n[${i + 1}] ${message}（${((Date.now() - t0) / 1000).toFixed(0)} 秒）`);
      for (const c of session.chat.slice(from + 1)) if (c.role !== 'note') console.log(c.role === 'tool' ? `  · ${c.name} ${c.phase}${c.text ? `：${c.text}` : ''}` : `  ${c.text}`);
      const v = session.final && session.videos.get(session.final.videoId);
      if (!v) continue;
      fs.copyFileSync(v.path, path.join(outDir, `turn${i + 1}.mp4`));
      const { recipeOf } = await imp('server/editor.js');
      let layer = v;
      while (layer && !layer.cards && layer.from) layer = session.videos.get(layer.from);
      console.log('  成品', v.id, v.duration, '秒', JSON.stringify({ subtitle: v.recipe?.subtitle, cards: layer?.cards, items: recipeOf(v).inserts?.items.map((c) => [c.template, c.params]) }));
    }
  } catch (err) {
    console.error('FAILED', err.stack || err.message);
    return app.exit(1);
  }
  app.quit();
});
