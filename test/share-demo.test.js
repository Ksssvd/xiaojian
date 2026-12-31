// share-demo.sh 的收尾：用假的小剪和假的 cpolar 跑真脚本，不联网、不碰真实数据
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const program = (file, code) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!${process.execPath}\n${code}`, { mode: 0o755 });
};
// 转码进程：不听 TERM / INT / HUP，只能强制结束
const RULES = 'xiaojian-demo-rules-2';
const newRules = (app) => { fs.mkdirSync(path.join(app, 'Contents', 'Resources'), { recursive: true }); fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'app.asar'), `二进制\0${RULES}\0`); };
const STUBBORN = "for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {}); setInterval(() => {}, 1000);";

for (const { name, signal, polite } of [
  { name: '小剪弹窗不肯退，转码还在跑', signal: 'SIGINT', polite: false },
  { name: '在真终端里按 Ctrl+C，转码还在跑', signal: 'Ctrl+C', polite: false },
  { name: '小剪自己先退了，留下转码进程', signal: 'SIGINT', polite: true },
  { name: '直接关掉终端窗口', signal: 'SIGHUP', polite: false },
  { name: '主人关了小剪的窗口', signal: '小剪退出', polite: true },
  { name: '小剪崩溃或被强制退出，转码还在跑', signal: '小剪崩溃', polite: false },
  { name: '脚本被强行结束，来不及收尾', signal: 'SIGKILL', polite: false },
  { name: 'cpolar 自己断了', signal: 'cpolar 断了', polite: false },
]) {
  test(`结束演示（${name}）：隧道、小剪、转码都确认结束，临时文件清掉，日常小剪不受影响`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-demo-sh-'));
    const demo = path.join(dir, 'demo');
    const bin = path.join(dir, 'bin');
    const app = path.join(dir, '小剪.app');
    const daily = path.join(dir, '日常', '小剪');
    const pids = path.join(dir, 'pids');
    fs.mkdirSync(pids);
    fs.mkdirSync(path.join(dir, '.cpolar'));
    fs.writeFileSync(path.join(dir, '.cpolar', 'cpolar.yml'), '');
    fs.mkdirSync(demo);
    fs.writeFileSync(path.join(demo, '.xiaojian-demo'), '');
    fs.writeFileSync(path.join(demo, 'config.json'), '{"keys":{"DASHSCOPE_API_KEY":"x"}}');
    const note = (who) => `require('node:fs').writeFileSync(${JSON.stringify(pids)} + '/${who}', String(process.pid));`;
    program(path.join(app, 'Contents', 'MacOS', '小剪'), `
      const fs = require('node:fs'), path = require('node:path'); ${note('app')}
      const data = process.env.XIAOJIAN_USER_DATA, ws = path.join(data, 'workspace');
      for (const d of ['tmp/seg', 'cache/light', 'edit', '../logs']) fs.mkdirSync(path.join(ws, d), { recursive: true });
      for (const f of ['tmp/seg/a.mp4', 'cache/light/x.mp4.tmp', 'edit/final.mp4.tmp', 'edit/v1_cut.mp4']) fs.writeFileSync(path.join(ws, f), 'x');
      fs.writeFileSync(path.join(data, 'logs', 'main.log'), '（分享模式）');
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(note('ffmpeg') + STUBBORN)}], { stdio: 'ignore' });
      ${polite ? "process.on('SIGTERM', () => process.exit(0));" : "for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {});"}
      require('node:http').createServer((q, r) => r.end('ok')).listen(+process.env.XIAOJIAN_SHARE_PORT, '127.0.0.1');`);
    newRules(app);
    program(path.join(bin, 'cpolar'), `${note('cpolar')} console.log('https://test.r1.cpolar.top'); ${STUBBORN}`);
    program(daily, `${note('daily')} setInterval(() => {}, 1000);`);
    const own = spawn(daily, { stdio: 'ignore' });
    const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    const script = path.join(ROOT, 'share-demo.sh');
    // expect 会开一个真的终端来跑脚本，再往里按键
    const cmd = signal === 'Ctrl+C'
      ? ['/usr/bin/expect', ['-c', `set timeout 30; spawn /bin/bash {${script}}; expect "演示结束按"; while {![file exists {${dir}/press}]} { after 100 }; send "\\003"; expect eof; exit [lindex [wait] 3]`]]
      : ['/bin/bash', [script]];
    const sh = spawn(...cmd, {
      env: { ...process.env, HOME: dir, PORT: String(port), PATH: `${bin}:${process.env.PATH}`, XIAOJIAN_APP: app, XIAOJIAN_DEMO_DATA: demo }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    sh.stdout.on('data', (d) => { out += d; });
    sh.stderr.on('data', (d) => { out += d; });
    const pidOf = (who) => Number(fs.readFileSync(path.join(pids, who), 'utf-8'));
    const all = ['app', 'ffmpeg', 'cpolar'];
    t.after(() => {
      for (const who of all) { try { process.kill(pidOf(who), 'SIGKILL'); } catch { /* 已经没了 */ } }
      own.kill('SIGKILL');
      sh.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    });
    for (let i = 0; i < 300 && !(/演示链接：https/.test(out) && [...all, 'daily'].every((w) => fs.existsSync(path.join(pids, w)))); i++) await sleep(100);
    assert.match(out, /演示链接：https:\/\/test/);
    const gone = new Promise((r) => { sh.once('exit', r); });
    if (signal === 'Ctrl+C') fs.writeFileSync(path.join(dir, 'press'), '');
    else if (signal === '小剪退出') process.kill(pidOf('app'), 'SIGTERM');
    else if (signal === '小剪崩溃') process.kill(pidOf('app'), 'SIGKILL');
    else if (signal === 'cpolar 断了') process.kill(pidOf('cpolar'), 'SIGKILL');
    else sh.kill(signal);
    const until = async (fn, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (fn()) return true; return false; };
    assert.ok(await until(() => !alive(pidOf('cpolar')), 5000), `链接还开着\n${out}`);
    assert.ok(await until(() => sh.exitCode !== null || sh.signalCode !== null, 40_000), `脚本没有结束\n${out}`);
    await gone;
    if (signal === 'SIGKILL') { // 由旁边盯着的来收尾
      assert.ok(await until(() => all.every((w) => !alive(pidOf(w))), 8000), '小剪没有关掉');
      assert.ok(alive(pidOf('daily')), '日常小剪被误杀了');
      return;
    }
    assert.deepEqual(all.filter((w) => alive(pidOf(w))), [], `还活着的进程\n${out}`);
    assert.ok(alive(pidOf('daily')), '日常小剪被误杀了');
    const left = (d) => { try { return fs.readdirSync(path.join(demo, 'workspace', d)); } catch { return []; } };
    assert.deepEqual([left('tmp'), left('cache/light'), left('edit')], [[], [], ['v1_cut.mp4']]);
    assert.match(out, /演示已结束/);
  });
}

test('上次的内容清不掉：说明原因、停下，小剪和链接都不打开', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-demo-clear-'));
  const [demo, bin, app] = ['demo', 'bin', '小剪.app'].map((f) => path.join(dir, f));
  const locked = path.join(demo, 'workspace', 'uploads');
  t.after(() => { fs.chmodSync(locked, 0o755); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const d of [locked, path.join(dir, '.cpolar')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dir, '.cpolar', 'cpolar.yml'), '');
  fs.writeFileSync(path.join(demo, '.xiaojian-demo'), '');
  fs.writeFileSync(path.join(locked, '上位访客.mp4'), 'x');
  fs.chmodSync(locked, 0o555); // 里面的文件删不掉
  const mark = (who) => `require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, 'opened-'))} + '${who}', '');`;
  program(path.join(app, 'Contents', 'MacOS', '小剪'), mark('app'));
  newRules(app);
  program(path.join(bin, 'cpolar'), mark('cpolar'));
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const sh = spawn('/bin/bash', [path.join(ROOT, 'share-demo.sh')], { env: { ...process.env, HOME: dir, PORT: String(port), PATH: `${bin}:${process.env.PATH}`, XIAOJIAN_APP: app, XIAOJIAN_DEMO_DATA: demo }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [sh.stdout, sh.stderr]) s.on('data', (d) => { out += d; });
  const killer = setTimeout(() => sh.kill('SIGINT'), 20_000); // 没停下来的话，别把测试挂住
  const code = await new Promise((r) => { sh.once('close', r); });
  clearTimeout(killer);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('opened-')), []);
  assert.equal(code, 1);
  assert.match(out, /没能清空/);
  assert.doesNotMatch(out, /演示链接：|已失效/);
});

/** 跑一次开不成的演示：返回退出码、输出、打开过什么 */
async function refused(t, { app: appCode = '', marked = true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-demo-no-'));
  const [demo, bin, app] = ['demo', 'bin', '小剪.app'].map((f) => path.join(dir, f));
  fs.mkdirSync(path.join(dir, '.cpolar'));
  fs.writeFileSync(path.join(dir, '.cpolar', 'cpolar.yml'), '');
  fs.mkdirSync(path.join(demo, 'workspace'), { recursive: true });
  fs.writeFileSync(path.join(demo, 'workspace', '上次的'), 'x');
  fs.writeFileSync(path.join(demo, '.xiaojian-demo'), '');
  fs.writeFileSync(path.join(demo, 'config.json'), '{"keys":{"DASHSCOPE_API_KEY":"x"}}');
  const mark = (who) => `require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, 'opened-'))} + '${who}', String(process.pid));`;
  program(path.join(app, 'Contents', 'MacOS', '小剪'), `${mark('app')} const LOGS = process.env.XIAOJIAN_USER_DATA + '/logs'; require('node:fs').mkdirSync(LOGS, { recursive: true }); require('node:fs').writeFileSync(LOGS + '/main.log', '（分享模式）'); ${appCode}`);
  if (marked) newRules(app);
  program(path.join(bin, 'cpolar'), `${mark('cpolar')} console.log('https://test.r1.cpolar.top'); setInterval(() => {}, 1000);`);
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const sh = spawn('/bin/bash', [path.join(ROOT, 'share-demo.sh')], { env: { ...process.env, HOME: dir, PORT: String(port), PATH: `${bin}:${process.env.PATH}`, XIAOJIAN_APP: app, XIAOJIAN_DEMO_DATA: demo, PIDS: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('opened-'))) try { process.kill(Number(fs.readFileSync(path.join(dir, f), 'utf-8')), 'SIGKILL'); } catch { /* 已经没了 */ } fs.rmSync(dir, { recursive: true, force: true }); });
  let out = '';
  for (const s of [sh.stdout, sh.stderr]) s.on('data', (d) => { out += d; });
  const killer = setTimeout(() => sh.kill('SIGINT'), 15_000);
  const code = await new Promise((r) => { sh.once('exit', r); });
  clearTimeout(killer);
  return { code, out, opened: fs.readdirSync(dir).filter((f) => f.startsWith('opened-') && f !== 'opened-other').sort(), kept: fs.existsSync(path.join(demo, 'workspace', '上次的')) };
}

test('装的小剪是旧版：停下、让先更新，什么都不打开也不清空；新版里确实有这个记号', async (t) => {
  const r = await refused(t, { marked: false });
  assert.deepEqual([r.code, r.opened, r.kept], [1, [], true], r.out);
  assert.match(r.out, /旧版[\s\S]*先更新/);
  for (const f of ['server/index.js', 'share-demo.sh']) assert.ok(fs.readFileSync(path.join(ROOT, f), 'utf-8').includes(RULES), f);
});

test('端口在小剪启动时被别的程序占了：不开链接', async (t) => {
  const other = `require('node:fs').writeFileSync(process.env.PIDS + '/opened-other', String(process.pid)); require('node:http').createServer((q, r) => r.end('别的服务')).listen(+process.env.XIAOJIAN_SHARE_PORT, '127.0.0.1');`;
  const r = await refused(t, { app: `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(other)}], { detached: true, stdio: 'ignore' }); setInterval(() => {}, 1000);` });
  assert.deepEqual([r.code, r.opened], [1, ['opened-app']], r.out);
  assert.match(r.out, /端口 \d+ 被别的程序占用/);
  assert.doesNotMatch(r.out, /演示链接：/);
});
