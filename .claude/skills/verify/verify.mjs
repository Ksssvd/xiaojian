// 小剪端到端验收：像用户一样点真实界面，再检查导出的文件。用法见 SKILL.md。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import WebSocket from 'ws';
import { ffmpegPath, ffprobePath } from '../../../server/media.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const again = process.argv[2]; // 传上一次的临时目录：接着用那次的 AI 成片，跳过付费步骤
const DIR = again ? path.resolve(again) : fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-verify-'));
const t0 = Date.now();
const at = (...p) => path.join(DIR, ...p);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const [W, H] = [1080, 1920];
let failed = 0;
const kids = [];

function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}秒 ${ok ? '✅' : '❌'} ${name}${detail === '' ? '' : `：${detail}`}`);
}
function sh(cmd, args, opt = {}) {
  const r = spawnSync(cmd, args, { maxBuffer: 1 << 28, ...opt });
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} 失败：${r.stderr}`);
  return r;
}
const ff = (...args) => sh(ffmpegPath(), ['-v', 'error', '-y', ...args]);
const probe = (f) => JSON.parse(sh(ffprobePath(), ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', f]).stdout);
const lengthOf = (f) => Number(probe(f).format.duration);

// ---------- 素材：四段不同底色，看颜色就知道哪段被剪掉了 ----------
const PARTS = [
  { name: 'blue', color: '0x2040C0', say: '大家好，今天给你介绍一个剪视频的小工具。' },
  { name: 'red', color: '0xC02020', quiet: 3 },
  { name: 'green', color: '0x20A040', say: '这句话是我说错的，请把它删掉。' },
  { name: 'yellow', color: '0xD0C020', say: '它可以自动剪掉停顿，再给视频加上字幕。' },
];
function makeMedia() {
  for (const p of PARTS) {
    if (again) { p.len = lengthOf(at(`${p.name}.mov`)); continue; }
    if (p.say) sh('say', ['-v', 'Tingting', '-o', at(`${p.name}.aiff`), p.say]);
    p.len = p.quiet || lengthOf(at(`${p.name}.aiff`));
    ff('-f', 'lavfi', '-i', `color=${p.color}:s=${W}x${H}:r=30`, '-f', 'lavfi', '-i', 'testsrc2=s=600x600:r=30',
      ...(p.say ? ['-i', at(`${p.name}.aiff`)] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
      '-filter_complex', '[0][1]overlay=240:500', '-t', String(p.len), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-af', 'apad', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', at(`${p.name}.mov`));
  }
  if (again) return;
  fs.writeFileSync(at('list.txt'), PARTS.map((p) => `file '${at(`${p.name}.mov`)}'`).join('\n'));
  ff('-f', 'concat', '-safe', '0', '-i', at('list.txt'), '-c:v', 'copy', '-c:a', 'aac', at('口播.mp4'));
  ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=2', '-pix_fmt', 'yuv420p', at('没声音.mp4'));
  fs.writeFileSync(at('坏文件.mp4'), Buffer.alloc(50_000, 7));
  fs.writeFileSync(at('空文件.mp4'), '');
  fs.writeFileSync(at('不是视频.txt'), 'hello');
}

// ---------- 打开窗口并操作 ----------
async function openApp(env = {}) {
  const child = spawn(electron, ['--remote-debugging-port=0', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', path.join(HERE, 'launch.mjs')],
    { cwd: ROOT, env: { ...process.env, VERIFY_DIR: DIR, XIAOJIAN_USER_DATA: at('data'), ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  kids.push(child);
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const until = async (what, fn) => {
    for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200)) { const r = await fn(); if (r) return r; }
    throw new Error(`${what}没等到\n${err.slice(-800)}`);
  };
  const port = await until('应用启动', () => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(err)?.[1]);
  const target = await until('主窗口', async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && t.url.startsWith('http')));
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  let seq = 0;
  const waiting = new Map();
  ws.on('message', (raw) => { const m = JSON.parse(raw); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    waiting.set(++seq, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
    ws.send(JSON.stringify({ id: seq, method, params }));
  });
  const run = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`页面执行出错：${r.exceptionDetails.exception?.description || expression}`);
    return r.result.value;
  };
  const page = {
    run,
    state: () => run("fetch('/api/state').then((r) => r.json())"),
    async wait(what, expr, ms = 30_000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await run(expr).catch(() => false)) return;
      await page.shot('卡住').catch(() => {});
      throw new Error(`等了 ${ms / 1000} 秒还没有：${what}（截图 卡住.png）`);
    },
    /** 用真实鼠标事件点；等按钮能点、位置也停稳了再点（画面加载会把按钮挤走），5 秒还不行就报错 */
    async click(sel, times = 1) {
      const find = () => run(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled) return null;
        e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2;
        const top = document.elementFromPoint(x, y); return r.width && (e.contains(top) || top?.contains(e)) ? { x, y } : null; })()`);
      let p = null;
      for (const end = Date.now() + 5000; ; await sleep(100)) {
        const last = p;
        p = await find();
        if (p && last && p.x === last.x && p.y === last.y) break;
        if (Date.now() > end) { await page.shot('点不到'); throw new Error(`点不到 ${sel}（截图 点不到.png）`); }
      }
      for (let n = 1; n <= times; n++) for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: n });
    },
    type: (text) => cdp('Input.insertText', { text }),
    async pick(...files) {
      await run("document.querySelector('#toast').hidden = true");
      const { result } = await cdp('Runtime.evaluate', { expression: "document.querySelector('#file-input')" });
      await cdp('DOM.setFileInputFiles', { files: files.map((f) => at(f)), objectId: result.objectId });
    },
    async toast(ms = 10_000) {
      await page.wait('提示', "!document.querySelector('#toast').hidden", ms);
      return run("document.querySelector('#toast').textContent");
    },
    async shot(name) {
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(at(`${name}.png`), Buffer.from(data, 'base64'));
    },
    async close() {
      ws.terminate();
      const gone = new Promise((r) => { child.once('exit', r); });
      child.kill();
      const force = setTimeout(() => { console.log('⚠️ 窗口 5 秒内没有正常退出，已强制关闭'); child.kill('SIGKILL'); }, 5000);
      await gone;
      clearTimeout(force);
    },
  };
  await page.wait('界面加载', "document.readyState === 'complete' && !!window.xj?.saveReview");
  return page;
}
const IDLE = '!state.busy';

// ---------- 检查成片 ----------
function inspect(label, file, want, { subtitle }) {
  ff('-xerror', '-i', file, '-f', 'null', '-'); // 从头到尾解码一遍，坏了会报错
  const info = probe(file);
  const v = info.streams.find((s) => s.codec_type === 'video');
  const a = info.streams.find((s) => s.codec_type === 'audio');
  const dur = Number(info.format.duration);
  check(`${label}：能完整播放，时长和界面一致`, Math.abs(dur - want) < 0.15, `${dur.toFixed(2)} 秒 / 界面 ${want.toFixed(2)} 秒`);
  check(`${label}：分辨率和原片一致`, v.width === W && v.height === H, `${v.width}×${v.height}`);
  const vol = a && Number(/mean_volume: (-?[\d.]+)/.exec(sh(ffmpegPath(), ['-hide_banner', '-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-']).stderr)?.[1]);
  check(`${label}：有声音，且和画面等长`, a && vol > -40 && Math.abs(a.duration - v.duration) < 0.1, a ? `平均 ${vol} dB，相差 ${Math.abs(a.duration - v.duration).toFixed(3)} 秒` : '没有音轨');

  // 每秒取 10 帧：左上角底色判断是哪一段；下方原本是纯色，有明暗反差说明有字幕
  const px = ff('-i', file, '-vf', 'fps=10,crop=40:40:20:200,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-').stdout;
  const secs = Object.fromEntries(PARTS.map((p) => [p.name, 0]));
  for (let i = 0; i < px.length; i += 3) {
    const dist = (p) => [16, 8, 0].reduce((s, b, k) => s + Math.abs(((Number(p.color) >> b) & 255) - px[i + k]), 0);
    secs[PARTS.reduce((x, y) => (dist(y) < dist(x) ? y : x)).name] += 0.1;
  }
  const len = Object.fromEntries(PARTS.map((p) => [p.name, p.len]));
  check(`${label}：该删的删了（红=停顿，绿=说错的话）`, secs.red < 1.2 && secs.green < 0.5, `红剩 ${secs.red.toFixed(1)} 秒，绿剩 ${secs.green.toFixed(1)} 秒`);
  check(`${label}：该留的还在（蓝、黄两段）`, secs.blue > len.blue * 0.7 && secs.yellow > len.yellow * 0.7, `蓝 ${secs.blue.toFixed(1)}/${len.blue.toFixed(1)}，黄 ${secs.yellow.toFixed(1)}/${len.yellow.toFixed(1)} 秒`);
  const [w, h] = [108, 70];
  const gray = ff('-i', file, '-vf', 'fps=5,crop=1080:700:0:1200,scale=108:70', '-f', 'rawvideo', '-pix_fmt', 'gray', '-').stdout;
  let on = 0;
  const total = gray.length / (w * h);
  for (let i = 0; i < total; i++) { const f = gray.subarray(i * w * h, (i + 1) * w * h); if (Math.max(...f) - Math.min(...f) > 80) on++; }
  check(`${label}：${subtitle ? '有' : '没有'}字幕`, subtitle ? on / total > 0.6 : on === 0, `${Math.round((on / total) * 100)}% 的画面有字`);
  ff('-i', file, '-vf', `fps=${6 / dur},scale=270:-2,tile=6x1`, '-frames:v', '1', at(`${label}-抽帧.png`));
}
async function exportOnce(page, want) {
  const before = new Set(fs.readdirSync(at('downloads')));
  await page.click('#export-menu-btn');
  await page.click(want);
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(200)) {
    const f = fs.readdirSync(at('downloads')).find((x) => !before.has(x) && x.endsWith('.mp4'));
    if (f) { await sleep(300); return at('downloads', f); }
  }
  throw new Error('点了导出，但 10 秒内没有新文件');
}

// ---------- Mac 应用 ----------
async function importAndCut(page) {
  await page.pick('坏文件.mp4', '空文件.mp4', '不是视频.txt');
  const bad = await page.toast();
  check('坏文件、空文件、非视频：都被挡下并说明原因', ['坏文件', '空文件', '不是视频'].every((n) => bad.includes(n)) && !(await page.state()).videos.length, bad);

  await page.pick('口播.mp4');
  await page.wait('转写完成', "[...state.videos.values()].some((v) => v.kind === 'source' && v.status !== 'transcribing')", 60_000);
  const src = (await page.state()).videos[0];
  check('导入并转写口播视频', src.status === 'ready' && src.wordCount > 10, src.error || `${src.duration.toFixed(1)} 秒，${src.wordCount} 个词`);
  if (src.status !== 'ready') throw new Error('转写没成功，后面的付费剪辑不再继续');
  await page.pick('口播.mp4');
  check('同一条视频导入两次：只留一条', /已经导入过/.test(await page.toast()) && (await page.state()).videos.length === 1);

  // 唯一一次调用付费模型
  await page.click('#chat-input');
  await page.type('剪掉长停顿，把「这句话是我说错的，请把它删掉」这一句删掉，再加上字幕');
  await page.click('#send-btn', 2);
  await page.wait('开始剪', 'state.busy');
  await page.wait('剪完', IDLE, 120_000);
  await sleep(300);
  await page.shot('剪辑完成');
  const st = await page.state();
  check('双击发送：只发出一次', st.chat.filter((c) => c.role === 'user').length === 1);
  if (!st.final) throw new Error(`没有出成片：${JSON.stringify(st.chat.slice(-3))}`);
  inspect('AI成片', await exportOnce(page, '#export-btn'), st.final.duration, { subtitle: true });
}
async function macFlow() {
  const page = await openApp();
  if (!again) await importAndCut(page);

  // 以下都在本机完成，不花钱。切换字幕、重新出片，中途停止
  await page.wait('成片', 'state.final');
  const first = await page.state();
  await page.click('#nav-work');
  await page.click('#tab-review');
  await page.wait('文字稿', "!document.querySelector('#rv-main').hidden");
  // 先带着字幕试停止：不带字幕的一秒内就出完，来不及点
  const wasOn = await page.run("document.querySelector('#rv-sub').checked");
  if (!wasOn) await page.click('#rv-sub');
  await page.click('#rv-pace [data-pace=relaxed]'); // 稿子有变化才能出片，停下后换回来
  await page.click('#rv-render');
  await page.wait('开始出片', 'state.busy');
  await sleep(550); // 应用把头半秒内的第二下当成手快双击，不算停止
  await page.click('#rv-render');
  await page.wait('停下', IDLE);
  await sleep(300);
  let st = await page.state();
  const said = st.chat.filter((c) => c.role === 'agent').at(-1)?.text || '';
  check('中途停止：停下了，原来的成片没变', /停下/.test(said) && st.final?.videoId === first.final.videoId && st.versions.list.length === first.versions.list.length, said.slice(-60));
  await page.shot('停止之后');

  await page.click('#rv-pace [data-pace=natural]');
  if (wasOn) await page.click('#rv-sub'); // 和原来的成片要不一样
  const subtitle = await page.run("document.querySelector('#rv-sub').checked");
  await page.click('#rv-render', 2);
  await page.wait('开始出片', 'state.busy');
  await page.wait('出完片', IDLE, 60_000);
  await sleep(300);
  st = await page.state();
  check('停止后再出片，且双击按钮：只多一版', st.versions.list.length === first.versions.list.length + 1, `${first.versions.list.length} → ${st.versions.list.length} 版`);
  await page.click('#tab-final');
  // 连着导出两次，中间不等：多半落在同一秒，两份都要在
  const had = new Set(fs.readdirSync(at('downloads')));
  const added = () => fs.readdirSync(at('downloads')).filter((x) => !had.has(x) && x.endsWith('.mp4')).sort();
  for (let i = 0; i < 2; i++) { await page.click('#export-menu-btn'); await page.click('#export-btn'); }
  for (const end = Date.now() + 10_000; added().length < 2 && Date.now() < end;) await sleep(200);
  await sleep(300);
  const [one, two] = added().map((f) => at('downloads', f));
  check('连续导出两次：两份都在，内容一样', added().length === 2 && fs.readFileSync(one).equals(fs.readFileSync(two)), added().join('、'));
  inspect('手改成片', two, st.final.duration, { subtitle });
  await sleep(1000); // 等应用把素材登记存盘
  // 改着字、没按回车就关窗口
  await page.click('#tab-review');
  await page.click('#rv-text .w[data-i="1"]', 2);
  await page.wait('改字的输入框', "!!document.querySelector('.rv-input')");
  const typed = `关窗${Date.now() % 10000}`; // 每次不同：接着用上次的目录时，不会把上次存的当成这次的
  await page.type(typed);
  await page.shot('关窗之前');
  await page.close();
  const saved = JSON.parse(fs.readFileSync(at('data', 'workspace', 'edits', 's1.json'), 'utf-8')).doc.fixes;
  check('改着字就关窗口：打的字存上了', saved[1] === typed, JSON.stringify(saved));
  return st;
}

// ---------- 关窗口时存不上：用一份数据副本，把存稿子的文件夹改成不能写 ----------
async function saveFailFlow() {
  const data = at(`data-save-${Date.now()}`);
  fs.cpSync(at('data'), data, { recursive: true });
  const edits = path.join(data, 'workspace', 'edits');
  const kept = path.join(data, 'unsaved');
  fs.mkdirSync(kept, { recursive: true });
  const fixes = () => JSON.parse(fs.readFileSync(path.join(edits, 's1.json'), 'utf-8')).doc.fixes;
  const log = at('弹窗.log');
  const asked = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n').length : 0);
  const open = async (picks = '') => {
    const page = await openApp({ XIAOJIAN_USER_DATA: data, VERIFY_DIALOG: picks || '1' });
    await page.click('#nav-work');
    await page.click('#tab-review');
    await page.wait('文字稿', "document.querySelectorAll('#rv-text .w').length > 1");
    return page;
  };
  const type = async (page, text, i = 1) => {
    await page.click(`#rv-text .w[data-i="${i}"]`, 2);
    await page.wait('改字的输入框', "!!document.querySelector('.rv-input')");
    await page.type(text);
  };
  const before = asked();
  try {
    let page = await open();
    fs.chmodSync(edits, 0o555);
    await type(page, '存不上');
    await page.close();
    check('关窗口时存不上，但另记了一份：不打扰，直接关', asked() === before && fixes()[1] !== '存不上' && fs.existsSync(path.join(kept, 's1.json')));
    fs.chmodSync(edits, 0o755);
    page = await open();
    await sleep(500);
    check('重新打开（地址变了）：刚才没存上的字接回来了', fixes()[1] === '存不上' && !fs.existsSync(path.join(kept, 's1.json')), JSON.stringify(fixes()));
    await page.shot('没存上的接回来了');
    await page.close();
    page = await open('0,1'); // 先选重试，再选仍然关闭
    for (const d of [edits, kept]) fs.chmodSync(d, 0o555);
    await type(page, '都存不下');
    await page.close();
    check('两处都存不下：提示用户；重试还不行会再问，选「仍然关闭」能关掉', asked() === before + 2, fs.readFileSync(log, 'utf-8').trim().split('\n').at(-1));
    // 接着上面：选了「仍然关闭」。重开后主稿还是写不进去，上次记下的备份不能被之后的修改盖掉
    fs.chmodSync(kept, 0o755);
    page = await open();
    await type(page, '上次的');
    await page.close();
    page = await open('0,1');
    await sleep(500);
    const shown = await page.run(`document.querySelector('#rv-text .w[data-i="1"]').textContent`);
    const told = await page.run("!document.querySelector('#rv-unsaved').hidden");
    await page.shot('重开后还是存不上');
    fs.chmodSync(kept, 0o555);
    const n = asked();
    await type(page, '没处放', 2);
    await page.close(); // 重试 → 仍然关闭
    const noted = JSON.parse(fs.readFileSync(path.join(kept, 's1.json'), 'utf-8')).doc.fixes;
    check('重开后还是存不上：显示上次的修改并提示；仍然关闭后，那份备份还在', shown === '上次的' && told && asked() === n + 2 && noted[1] === '上次的' && !noted[2], JSON.stringify({ shown, told, noted }));
    fs.chmodSync(kept, 0o755);
    page = await open();
    await type(page, '这次的', 2);
    await page.run("document.querySelector('.rv-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))");
    await sleep(700);
    fs.chmodSync(edits, 0o755);
    await page.click('#rv-unsaved button');
    await sleep(700);
    const end = fixes();
    check('再重开、改别的词、恢复写入：上次和这次的修改都在，备份划掉', end[1] === '上次的' && end[2] === '这次的' && !fs.existsSync(path.join(kept, 's1.json')) && await page.run("document.querySelector('#rv-unsaved').hidden"), JSON.stringify(end));
    await page.shot('恢复写入后都在');
    await page.close();
  } finally { for (const d of [edits, kept]) fs.chmodSync(d, 0o755); }
}

// ---------- 模型服务出错：用本机假服务，不花钱；单独一份数据 ----------
async function failFlow() {
  let ok = false;
  const fake = http.createServer((req, res) => {
    if (!ok) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"code":"InvalidApiKey","message":"bad key"}}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"接上了。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise((r) => { fake.listen(0, '127.0.0.1', r); });
  const env = { XIAOJIAN_USER_DATA: at(`data-fail-${Date.now()}`), DASHSCOPE_API_KEY: 'sk-fake-for-verify', DASHSCOPE_BASE_URL: `http://127.0.0.1:${fake.address().port}` };
  const note = "document.querySelector('.err-note p')?.textContent || ''";
  let page = await openApp(env);
  await page.click('#chat-input');
  await page.type('剪掉废话');
  await page.click('#send-btn');
  await page.wait('失败提示', note);
  await sleep(6000); // 顶部弹出的提示 5 秒后消失
  check('服务出错：弹窗消失后，原因仍留在对话里', /API Key 无效/.test(await page.run(note)) && await page.run("document.querySelector('#toast').hidden"), await page.run(note));
  await page.shot('失败提示');
  await page.close();
  page = await openApp(env);
  await page.wait('失败提示', note);
  await page.shot('失败提示-重开后');
  ok = true;
  await page.click('.err-note [data-act="retry"]');
  await page.wait('重试的回复', "[...document.querySelectorAll('.msg-text')].some((e) => e.textContent.includes('接上了'))");
  await page.wait('空闲', IDLE);
  check('重开后提示还在，点「重试」能接着做', !(await page.run("!!document.querySelector('[data-act=retry]')")) && await page.run("document.querySelectorAll('.msg.user').length === 1"));
  await page.shot('失败提示-重试后');
  await page.close();
  fake.close();
}

// ---------- 网页版：接着用同一份临时数据，不带 Key，不会花钱 ----------
async function webFlow(mac) {
  const env = { ...process.env, CLIP_WORKSPACE: at('data', 'workspace'), PORT: '0', TRANSCRIBE_PROVIDER: 'local' };
  for (const k of ['DASHSCOPE_API_KEY', 'ARK_API_KEY', 'SILICONFLOW_API_KEY']) env[k] = '';
  const server = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
  kids.push(server);
  const url = await new Promise((resolve, reject) => {
    let out = '';
    server.stdout.on('data', (d) => { out += d; const m = /http:\/\/localhost:\d+/.exec(out); if (m) resolve(m[0]); });
    server.on('exit', () => reject(new Error('网页版没启动起来')));
  });
  const page = await openApp({ VERIFY_WEB_URL: url });
  await page.wait('恢复上次的成片', 'state.final');
  check('网页版：重新打开后成片和版本都在', (await page.state()).versions.list.length === mac.versions.list.length);
  await page.pick('坏文件.mp4');
  check('网页版：坏文件被挡下', /无法解析/.test(await page.toast()));
  const silent = "[...state.videos.values()].filter((v) => v.name.includes('没声音') && v.status === 'ready').length";
  const had = await page.run(silent); // 接着上次跑时，里面已经有以前传的
  await page.pick('没声音.mp4');
  await page.wait('上传完成', `${silent} > ${had}`);
  check('网页版：能上传没有声音的视频', true);
  await page.click('#nav-work');
  await page.click('#tab-review');
  await page.wait('文字稿', "!document.querySelector('#rv-main').hidden");
  await page.click('#rv-sub');
  const subtitle = await page.run("document.querySelector('#rv-sub').checked");
  await page.click('#rv-render');
  await page.wait('开始出片', 'state.busy');
  await page.wait('出完片', IDLE, 60_000);
  await sleep(300);
  await page.click('#tab-final');
  await page.shot('网页版');
  const { final } = await page.state();
  inspect('网页版成片', await exportOnce(page, '#download-btn'), final.duration, { subtitle });
  await page.click('#chat-input');
  const notes = "[...document.querySelectorAll('.err-note p')].filter((e) => e.textContent.includes('.env')).length";
  const before = await page.run(notes); // 接着上次跑时，上次的提示还在
  await page.type('再紧凑一点');
  await page.click('#send-btn');
  await page.wait('失败提示', `${notes} > ${before}`);
  check('网页版：没配 Key 时，对话里说明去哪里填', true);
  await page.shot('网页版-失败提示');
  await page.close();
  server.kill();
}

console.log(`临时目录：${DIR}`);
try {
  makeMedia();
  await Promise.all([macFlow().then(async (st) => { await saveFailFlow(); await webFlow(st); }), failFlow()]);
} catch (err) {
  check('流程中断', false, err.message);
} finally {
  for (const k of kids) k.kill();
}
console.log(`\n${failed ? `有 ${failed} 项没通过` : '全部通过'}，用时 ${Math.round((Date.now() - t0) / 1000)} 秒。请打开临时目录里的「*-抽帧.png」和界面截图看一眼。`);
process.exit(failed ? 1 : 0);
