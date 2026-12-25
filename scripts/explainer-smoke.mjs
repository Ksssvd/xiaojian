// 动画视频端到端冒烟（不经过聊天 Agent，直接跑流水线）：真实写稿、真实配音、真实渲染、真实质检。
// 用法：npx electron scripts/explainer-smoke.mjs <输出目录> "<需求>" [秒数] [9:16|16:9] [主题]
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.endsWith('.mjs'));
const [outDir, brief, seconds = '30', aspect = '9:16', theme] = args;
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);

app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const t0 = Date.now();
  try {
    process.env.CLIP_WORKSPACE = path.join(outDir, 'workspace');
    process.env.MODEL_ID = process.env.XIAOJIAN_MODEL_ID || 'bailian:deepseek-v4.1-flash';
    const server = await imp('server/index.js');
    const port = await server.startServer({ port: 0, host: '127.0.0.1' });
    const { setFrameRenderer } = await imp('server/explainer/render.js');
    const { ffmpegPath } = await imp('server/media.js');
    const { createFrameRenderer } = await imp('desktop/frame-renderer.mjs');
    setFrameRenderer(createFrameRenderer(() => `http://127.0.0.1:${port}`, ffmpegPath));
    const { createExplainer, summarize } = await imp('server/explainer/pipeline.js');
    const { session } = await imp('server/state.js');
    let last = '';
    let { project, videoPath } = await createExplainer({ brief, seconds: Number(seconds), aspect, theme, direct: true }, {
      session,
      onStatus: (t) => { if (t !== last && !/渲染画面 [1-9]?[1-9]%/.test(t)) console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)}s] ${t}`); last = t; },
    });
    // 可选：同时发两个修改（模拟 Agent 并行调用），验证会排队、互不覆盖
    if (process.env.SMOKE_PARALLEL_EDIT) {
      const { editExplainer } = await imp('server/explainer/pipeline.js');
      const t1 = Date.now();
      const rs = await Promise.allSettled([
        editExplainer({ project_id: project.id, theme: 'night' }, { session }),
        editExplainer({ project_id: project.id, voice: 'male' }, { session }),
      ]);
      const last = rs.filter((r) => r.status === 'fulfilled').pop();
      if (last) ({ project, videoPath } = last.value);
      console.log('PARALLEL_EDIT', JSON.stringify(rs.map((r) => r.status === 'fulfilled' ? { ok: true, theme: r.value.project.theme, voice: r.value.project.voice, qa: r.value.project.qa.passed } : { ok: false, err: r.reason.message.slice(0, 120) })), 'ms', Date.now() - t1);
    }
    const dest = path.join(outDir, `${project.id}.mp4`);
    fs.copyFileSync(videoPath, dest);
    fs.copyFileSync(path.join(path.dirname(videoPath), 'contact.png'), path.join(outDir, `${project.id}-contact.png`));
    const sum = summarize(project);
    console.log('RESULT', JSON.stringify({ seconds_total: (Date.now() - t0) / 1000, renderMs: project.renderMs, file: dest, ...sum, cost: project.cost }, null, 1));
  } catch (err) {
    console.error('FAILED', err.stack || err.message);
    return app.exit(1);
  }
  app.quit();
});
