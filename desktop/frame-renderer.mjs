// 动画逐帧渲染器（只在 Electron 里能用）：离屏窗口打开合成页，按时间一帧帧 seek → 截图 → 原始像素直接喂给 ffmpeg。
// 注：脚本里单独跑时要拦住 window-all-closed，否则关掉渲染窗口时 Electron 会自动退出。
import { BrowserWindow, session } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { looksBlank } from './frame-utils.mjs';

/** 等一个停不下来的步骤（开窗、截图）：点了停止就不等了，由外层关窗收尾 */
function orStop(promise, signal) {
  if (!signal) return promise;
  let stop;
  return Promise.race([promise, new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  })]).finally(() => signal.removeEventListener('abort', stop));
}

/** AI 写的代码可能死循环：20 秒没跑完按运行出错算，会自动让 AI 修 */
function runCode(win, code, what, signal) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`动画代码${what}卡住了，20 秒没有完成`), { code: 'runtime_error' })), 20_000);
  });
  const done = win.webContents.executeJavaScript(code);
  done.catch(() => {}); // 停下时窗口先关了，它之后报的错不用管
  return orStop(Promise.race([done, late]), signal).finally(() => clearTimeout(timer));
}
const seekCode = (win, t, signal) => runCode(win, `window.seekCode(${t.toFixed(5)})`, `在 ${t.toFixed(1)}s `, signal);

/**
 * AI 写的动画代码单独用一个会话：主窗口的会话会给本机请求自动带上通行证，放在一起它就能打开主人的数据。
 * 这里只放行渲染要用的页面文件，别的地址（接口、素材、外网）一律不通。
 */
function codeSession(baseUrl) {
  const ses = session.fromPartition('codefilm');
  ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !d.url.startsWith(`${baseUrl}/explainer/`) }));
  return ses;
}

// 离屏窗口：不显示、不受屏幕大小限制、按 1 倍像素出图，每次截图都是 seek 之后的新帧（已用像素校验实测）。
// 首次冷启动偶发加载/解码异常时自动重试 1 次，避免无谓中断。
async function openPlayer(baseUrl, composition, signal) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    const win = new BrowserWindow({
      show: false,
      width: composition.width,
      height: composition.height,
      useContentSize: true,
      webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, zoomFactor: 1 },
    });
    try {
      const ready = preparePlayer(win, baseUrl, composition);
      ready.catch(() => {}); // 停下时窗口先关了，它之后报的错不用管
      await orStop(ready, signal);
      return win;
    } catch (err) {
      win.destroy(); // 打不开就关掉，不然看不见的窗口会一直占内存
      if (signal?.aborted) throw err;
      lastErr = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw lastErr;
}

async function preparePlayer(win, baseUrl, composition) {
  win.webContents.setFrameRate(60);
  // 页面里的报错写进主进程日志，方便排查模板问题
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 3) console.error('[player]', e.message);
  });
  await win.loadURL(`${baseUrl}/explainer/player.html`);
  // Chromium 按域名记住缩放比例，强制 1 倍，保证 1 个 CSS 像素 = 1 个视频像素
  win.webContents.setZoomFactor(1);
  await win.webContents.executeJavaScript(
    'new Promise((resolve, reject) => { const deadline = Date.now() + 30000; const c = () => window.playerReady ? resolve(true) : (Date.now() > deadline ? reject(new Error("动画合成页初始化超时")) : setTimeout(c, 20)); c(); })',
  );
  await win.webContents.executeJavaScript(`window.loadComposition(${JSON.stringify(composition)})`);
  // 预热：空转几帧，让合成器进入稳定状态（新窗口头几帧不可靠）
  for (let i = 0; i < 3; i++) {
    await win.webContents.executeJavaScript('window.seek(0)');
    await nextPaint(win, 1000);
  }
}

function nextPaint(win, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      win.webContents.removeListener('paint', onPaint);
      resolve(null);
    }, timeoutMs);
    function onPaint(e, dirty, image) {
      clearTimeout(timer);
      win.webContents.removeListener('paint', onPaint);
      resolve(image);
    }
    win.webContents.on('paint', onPaint);
    win.webContents.invalidate();
  });
}

/**
 * 画出一个时刻并取这一帧：seek 完成后强制重绘，拿重绘产生的那张图（离屏模式的 paint 事件）。
 * 新开窗口的头几帧偶尔是空白或上一帧（实测 20 张静帧里出现过 1–2 张），所以：
 * 开窗后先空转几帧预热（见 openPlayer），取到纯黑 / 透明帧就重画，最多 4 次。
 */
/** at：时刻 t（秒），或 { shot, lt } 表示第几个镜头的第几秒 */
async function frameAt(win, at, w, h, { settle = 0 } = {}) {
  const seek = typeof at === 'number' ? `window.seek(${at.toFixed(5)})` : `window.seekShot(${at.shot}, ${at.lt.toFixed(5)})`;
  let img = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    await win.webContents.executeJavaScript(seek);
    if (settle) {
      // 单张静帧：新挂上的图片 / emoji 图层要多等几次重绘才栅格化完，
      // 而且重绘事件里的图偶尔漏掉这些图层（实测图标宫格、图片展示两个模板），所以静帧改用截图
      // 电脑忙时截图可能还是 seek 之前的旧画面（实测高负载下约一半），先等页面连画两帧，确认新画面已提交
      await win.webContents.executeJavaScript(
        'new Promise((r) => { const t = setTimeout(r, 3000); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); })',
      );
      for (let k = 0; k < settle; k++) await nextPaint(win, 1000);
      img = await win.webContents.capturePage();
    } else {
      img = await nextPaint(win);
    }
    if (!img || img.isEmpty()) img = await win.webContents.capturePage();
    if (!looksBlank(img.toBitmap())) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  const size = img.getSize();
  if (size.width !== w || size.height !== h) img = img.resize({ width: w, height: h, quality: 'good' });
  return img;
}

/** 一帧帧画出来，边画边压成 mp4。frames 帧，第 i 帧画 atOf(i) 那一刻 */
async function encodeFrames(win, { frames, atOf, w, h, fps, outPath, ffmpeg, signal, onFrame }) {
  const ff = spawn(ffmpeg, [
    '-y', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${w}x${h}`, '-r', String(fps), '-i', '-',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', outPath,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  let errTail = '';
  let ffFailed = null;
  ff.stderr.on('data', (d) => (errTail = (errTail + d).slice(-800)));
  ff.stdin.on('error', (err) => { ffFailed = ffFailed || err; });
  const closed = new Promise((resolve, reject) => {
    ff.on('error', (err) => { ffFailed = ffFailed || err; reject(err); });
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else {
        const err = new Error(`视频编码失败: ${errTail.slice(-300)}`);
        ffFailed = ffFailed || err;
        reject(err);
      }
    });
  });
  // 防止未提前 await 时触发 unhandledRejection
  closed.catch(() => {});
  // 点了停止马上结束编码器：正卡在等它收下一帧、等它收尾时也能停
  const stop = () => ff.kill('SIGKILL');
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for (let i = 0; i < frames; i++) {
      signal?.throwIfAborted();
      if (ffFailed) throw ffFailed;
      const img = await frameAt(win, atOf(i), w, h);
      if (ffFailed) throw ffFailed;
      if (!ff.stdin.write(img.toBitmap())) {
        let drainTimer;
        await Promise.race([
          new Promise((r) => ff.stdin.once('drain', r)),
          new Promise((_, rej) => { drainTimer = setTimeout(() => rej(new Error('视频编码器写入超时')), 60_000); }),
          closed.then(() => { throw new Error('视频编码器提前退出'); }, (e) => { throw e; }),
        ]).finally(() => clearTimeout(drainTimer));
      }
      onFrame?.();
    }
    ff.stdin.end();
    await closed;
  } catch (err) {
    try { ff.kill('SIGKILL'); } catch {}
    fs.rmSync(outPath, { force: true });
    throw signal?.aborted ? signal.reason : err;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

export function createFrameRenderer(getBaseUrl, ffmpegPath) {
  return {
    /** 把点名的几个镜头各渲染成一条无声视频。clips: [{ shot: 第几个镜头, outPath }]。只开一个窗口 */
    async renderClips({ composition, fps = 30, clips, onProgress, signal }) {
      const { width: w, height: h } = composition;
      const jobs = clips.map((c) => {
        const s = composition.shots[c.shot];
        return { ...c, frames: Math.max(1, Math.round((s.end - s.start) * fps)) };
      });
      const total = jobs.reduce((n, j) => n + j.frames, 0);
      let done = 0;
      const win = await openPlayer(getBaseUrl(), composition, signal);
      try {
        for (const { shot, outPath, frames } of jobs) {
          await encodeFrames(win, {
            frames, atOf: (i) => ({ shot, lt: i / fps }), w, h, fps, outPath, ffmpeg: ffmpegPath(), signal,
            onFrame: () => { if (done++ % fps === 0) onProgress?.(done / total); },
          });
        }
      } finally {
        win.destroy();
      }
      return { frames: total };
    },

    /** 版面检查：在指定时间点量一遍每个文字元素的位置，返回 [{ time, issues }] */
    async inspect({ composition, times, signal }) {
      const [result] = await this.inspectBatch({ items: [{ composition, times }], signal });
      return result;
    },

    /** 批量版面检查：复用同一个离屏窗口，避免多张卡片反复开关窗口 */
    async inspectBatch({ items, signal }) {
      if (!items?.length) return [];
      const results = [];
      let win = null;
      let winSize = '';
      try {
        for (const { composition, times } of items) {
          signal?.throwIfAborted();
          const sizeKey = `${composition.width}x${composition.height}`;
          if (!win || winSize !== sizeKey) {
            win?.destroy();
            win = await openPlayer(getBaseUrl(), composition, signal);
            winSize = sizeKey;
          } else {
            await orStop(win.webContents.executeJavaScript(`window.loadComposition(${JSON.stringify(composition)})`), signal);
          }
          const out = [];
          for (const t of times) {
            signal?.throwIfAborted();
            await win.webContents.executeJavaScript(`window.seek(${t})`);
            out.push({ time: t, issues: await win.webContents.executeJavaScript('window.checkLayout()') });
          }
          results.push(out);
        }
        return results;
      } finally {
        win?.destroy();
      }
    },

    /** 同一时刻换不同主题各出一张 JPEG 小图；只开一个窗口，比逐套主题开窗快得多 */
    async renderThemes({ composition, time, items, width, signal }) {
      const win = await openPlayer(getBaseUrl(), composition, signal);
      try {
        for (const { theme, outPath } of items) {
          signal?.throwIfAborted();
          await win.webContents.executeJavaScript(`window.loadComposition(${JSON.stringify({ ...composition, theme })})`);
          const frame = frameAt(win, time, composition.width, composition.height, { settle: 3 });
          frame.catch(() => {});
          const img = await orStop(frame, signal);
          fs.writeFileSync(outPath, img.resize({ width, quality: 'good' }).toJPEG(85));
        }
      } finally {
        win.destroy();
      }
    },

    /** 渲染若干时间点的静帧 PNG（模板总览、质检、确定性测试用） */
    async renderStills({ composition, times, outPaths, signal }) {
      const win = await openPlayer(getBaseUrl(), composition, signal);
      try {
        for (let i = 0; i < times.length; i++) {
          signal?.throwIfAborted();
          const img = await frameAt(win, times[i], composition.width, composition.height, { settle: 3 });
          fs.writeFileSync(outPaths[i], img.toPNG());
        }
      } finally {
        win.destroy();
      }
    },

    /** 实验模式（代码成片）：沙箱隔离加载 AI 生成的动画代码，先抽 4 帧试跑验错，再逐帧编码成 MP4 */
    async renderCodeFilm({ spec, fps = 30, outPath, onProgress, signal }) {
      const { width: w, height: h, duration } = spec;
      const frames = Math.max(1, Math.round(duration * fps));
      signal?.throwIfAborted();
      const win = new BrowserWindow({
        show: false,
        width: w,
        height: h,
        useContentSize: true,
        webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, zoomFactor: 1, session: codeSession(getBaseUrl()) },
      });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (e) => e.preventDefault());
      try {
        win.webContents.setFrameRate(60);
        const ready = (async () => {
          await win.loadURL(`${getBaseUrl()}/explainer/code-host.html`);
          win.webContents.setZoomFactor(1);
          await win.webContents.executeJavaScript(
            'new Promise((resolve, reject) => { const dl = Date.now() + 20000; const c = () => window.codeHostReady ? resolve(true) : (Date.now() > dl ? reject(new Error("代码成片宿主初始化超时")) : setTimeout(c, 20)); c(); })',
          );
          const loaded = await runCode(win, `window.loadCodeFilm(${JSON.stringify(spec)})`, '初始化时', signal);
          if (!loaded?.ok) throw Object.assign(new Error(`动画代码初始化失败：${loaded?.error || '未知错误'}`), { code: 'runtime_error' });
          // 试跑 4 个关键时刻，提前捕获运行时错误（避免渲染到一半才炸）
          const probes = [0, duration * 0.35, duration * 0.72, Math.max(0, duration - 0.1)];
          for (const t of probes) {
            const r = await seekCode(win, t, signal);
            if (!r?.ok) throw Object.assign(new Error(`动画代码在 ${t.toFixed(1)}s 运行出错：${r?.error || '未知错误'}`), { code: 'runtime_error' });
          }
          // 预热离屏合成器
          const warm = await seekCode(win, 0, signal);
          if (!warm?.ok) throw Object.assign(new Error(`动画代码在 0.0s 运行出错：${warm?.error || '未知错误'}`), { code: 'runtime_error' });
          await nextPaint(win, 1000);
        })();
        ready.catch(() => {});
        await orStop(ready, signal);

        const ff = spawn(ffmpegPath(), [
          '-y', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${w}x${h}`, '-r', String(fps), '-i', '-',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outPath,
        ], { stdio: ['pipe', 'ignore', 'pipe'] });
        let errTail = '';
        let ffFailed = null;
        ff.stderr.on('data', (d) => (errTail = (errTail + d).slice(-800)));
        ff.stdin.on('error', (err) => { ffFailed = ffFailed || err; });
        const closed = new Promise((resolve, reject) => {
          ff.on('error', (err) => { ffFailed = ffFailed || err; reject(err); });
          ff.on('close', (code) => {
            if (code === 0) resolve();
            else {
              const err = new Error(`代码成片编码失败: ${errTail.slice(-300)}`);
              ffFailed = ffFailed || err;
              reject(err);
            }
          });
        });
        closed.catch(() => {});
        const stop = () => ff.kill('SIGKILL');
        signal?.addEventListener('abort', stop, { once: true });
        try {
          for (let i = 0; i < frames; i++) {
            signal?.throwIfAborted();
            if (ffFailed) throw ffFailed;
            const t = i / fps;
            let img = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              const r = await seekCode(win, t, signal);
              if (!r?.ok) throw Object.assign(new Error(`第 ${i + 1} 帧运行出错：${r?.error || '未知错误'}`), { code: 'runtime_error' });
              img = await nextPaint(win);
              if (!img || img.isEmpty()) img = await win.webContents.capturePage();
              if (!looksBlank(img.toBitmap())) break;
              await new Promise((res) => setTimeout(res, 50));
            }
            const size = img.getSize();
            if (size.width !== w || size.height !== h) img = img.resize({ width: w, height: h, quality: 'good' });
            if (ffFailed) throw ffFailed;
            if (!ff.stdin.write(img.toBitmap())) {
              let drainTimer;
              await Promise.race([
                new Promise((r) => ff.stdin.once('drain', r)),
                new Promise((_, rej) => { drainTimer = setTimeout(() => rej(new Error('视频编码器写入超时')), 60_000); }),
                closed.then(() => { throw new Error('视频编码器提前退出'); }, (e) => { throw e; }),
              ]).finally(() => clearTimeout(drainTimer));
            }
            if (i % fps === 0) onProgress?.((i + 1) / frames);
          }
          ff.stdin.end();
          await closed;
        } catch (err) {
          try { ff.kill('SIGKILL'); } catch {}
          fs.rmSync(outPath, { force: true });
          throw signal?.aborted ? signal.reason : err;
        } finally {
          signal?.removeEventListener('abort', stop);
        }
        return { frames };
      } finally {
        win.destroy();
      }
    },
  };
}
