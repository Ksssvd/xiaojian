// 剪口播时的通读和复核要另外花钱：要记账、欠费要说清、访客看不到充值的话、碰不到主人的素材。模型用本机假服务，不联网
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-read-cost-test-'));
Object.assign(process.env, {
  CLIP_WORKSPACE: path.join(TMP, 'workspace'), CLIP_CONFIG: path.join(TMP, 'config.json'),
  XIAOJIAN_LOCAL_TOKEN: 'rc-tok', XIAOJIAN_SHARE_PORT: '3999', DASHSCOPE_API_KEY: 'sk-rc-key-11111111', MODEL_ID: 'bailian:deepseek-v4.1-flash',
});
const ARREARAGE = { code: 'Arrearage', message: 'Access denied, please make sure your account is in good standing. #overdue-payment' };
const USAGE = { prompt_tokens: 1000, completion_tokens: 500 };
const ONE = (1000 * 2 + 500 * 8) / 1e6;
const FIX = { fixes: [{ why: '改口', from: 1, to: 1, head: '集合时间是', text: '四点。' }], unsure: [] };

let call = null; // 主对话第一步调用的工具
let reads = []; // 依次给通读、复核的回复；'欠费' 表示报错
const asked = []; // 通读和复核收到的请求
const talks = []; // 主对话收到的请求
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const ask = JSON.parse(body);
    const send = (delta, finish) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: USAGE })}\n\ndata: [DONE]\n\n`);
    };
    if (ask.tools) {
      talks.push(body);
      const now = call;
      call = null;
      return now ? send({ tool_calls: [{ index: 0, id: `c${talks.length}`, function: { name: now[0], arguments: JSON.stringify(now[1]) } }] }, 'tool_calls') : send({ content: '好的。' }, 'stop');
    }
    asked.push(body);
    const a = reads.shift() ?? { fixes: [] };
    if (a === '欠费') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: ARREARAGE })); }
    send({ content: JSON.stringify(a) }, 'stop');
  });
});
await new Promise((r) => model.listen(0, '127.0.0.1', r));
process.env.DASHSCOPE_BASE_URL = `http://127.0.0.1:${model.address().port}`;

const { startServer, stopServer } = await import('../server/index.js');
const { session, WORKSPACE } = await import('../server/state.js');
const { ffmpegPath } = await import('../server/media.js');
const { ARREARS_MSG, GUEST_MSG } = await import('../server/apiErrors.js');
const { say } = await import('./helpers/speech.mjs');
const base = `http://127.0.0.1:${await startServer({ port: 0, host: '127.0.0.1' })}`;
after(async () => { model.closeAllConnections(); model.close(); await stopServer(); fs.rmSync(TMP, { recursive: true, force: true }); });

const own = { 'x-xiaojian-local': 'rc-tok' };
const put = (id, dir) => {
  const { words, duration } = say('集合 时间 是 三点，(0.5) 哦 看岔 了，(0.4) 四点。(0.8) 记得 带 水。');
  const file = path.join(dir, `${id}.mp4`);
  execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=0x406080:s=160x90:r=15', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', String(duration), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
  session.videos.set(id, { id, kind: 'source', origin: 'upload', name: `${id}.mp4`, path: file, url: '', status: 'ready', duration, width: 160, height: 90, fps: 15, hasAudio: true, words, language: 'zh', loud: { speech: [], blip: [] } });
  return duration;
};
const end = put('s1', path.join(WORKSPACE, 'uploads'));
put('s2', path.join(WORKSPACE, 'uploads'));
put('s9', TMP); // 主人电脑上、数据目录以外的
const talk = async (headers, tool, answers, message = '说错的去掉') => {
  [call, reads] = [tool, answers];
  asked.length = talks.length = 0;
  const r = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ message }) });
  assert.equal(r.status, 200);
  for (const t0 = Date.now(); session.busy; await new Promise((x) => setTimeout(x, 15))) assert.ok(Date.now() - t0 < 30_000, '等太久了');
};
const failed = (chat) => chat.filter((c) => c.role === 'tool' && c.phase === 'error').at(-1)?.text;
const outputs = () => [...session.videos.values()].filter((v) => v.kind === 'output').length;
const ledger = () => { try { return JSON.parse(fs.readFileSync(path.join(WORKSPACE, 'cost.json'), 'utf-8')).llm; } catch { return 0; } };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} 应为 ${b}`);
const trim = (id = 's1') => ['trim_speech', { source_id: id, fix_mistakes: true }];
const join = ['cut_and_concat', { segments: ['s1', 's2'].map((source_id) => ({ source_id, start: 0, end })), fix_mistakes: true }];

test('欠费：通读或复核时报的，都马上停下说清楚，不重试、不留半成品；访客和发给 AI 的话里没有充值', async () => {
  for (const [tool, answers, n] of [[trim(), ['欠费'], 1], [trim(), [FIX, '欠费'], 2], [join, ['欠费'], 1]]) {
    const before = [outputs(), ledger()];
    await talk(own, tool, [...answers]);
    assert.equal(failed(session.chat), ARREARS_MSG);
    assert.equal(asked.length, n);
    await talk({}, tool, [...answers]);
    assert.equal(failed(session.guestChat), GUEST_MSG);
    assert.match(talks[1], new RegExp(GUEST_MSG));
    assert.doesNotMatch(JSON.stringify(JSON.parse(talks[1]).messages) + JSON.stringify(session.guestChat), /充值|欠费/);
    assert.equal(outputs(), before[0]);
    near(ledger(), before[1] + 2 * (n - 1) * ONE); // 成了的那次照样记账
  }
});

test('访客：只看得到自己的话，碰不到主人电脑上的素材', async () => {
  await talk(own, null, [], '主人的悄悄话');
  await talk({}, trim('s9'), []);
  assert.match(failed(session.guestChat), /找不到视频 s9/);
  assert.equal(asked.length, 0);
  await talk({}, ['cut_and_concat', { segments: [{ source_id: 's9', start: 0, end }], fix_mistakes: true }], []);
  assert.match(failed(session.guestChat), /找不到视频 s9/);
  assert.equal(asked.length, 0);
  await talk({}, trim(), [], '访客说：说错的去掉');
  assert.match(asked[0], /访客说：说错的去掉/);
  assert.doesNotMatch(asked[0], /悄悄话/);
});

test('账记不下来：停下说清楚，硬盘还满着就不再发付费的通读；腾出空间后补记', async () => {
  const before = ledger();
  const real = fs.writeFileSync;
  fs.writeFileSync = (file, ...a) => { if (/cost\.json/.test(String(file))) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return real(file, ...a); };
  try {
    await talk(own, trim('s2'), [FIX]);
    assert.match(failed(session.chat), /硬盘空间不够/);
    assert.equal(asked.length, 1, '复核也不再问');
    await talk(own, trim('s2'), [FIX]);
    assert.match(failed(session.chat), /硬盘空间不够/);
    assert.equal(asked.length, 0);
  } finally { fs.writeFileSync = real; }
  const n = outputs();
  await talk(own, trim('s2'), [FIX]);
  assert.equal(asked.length, 2);
  assert.equal(outputs(), n + 1);
  near(ledger(), before + 3 * ONE);
});

test('记的账不随「重置会话」消失', async () => {
  const before = ledger();
  assert.ok(before > 0);
  assert.equal((await fetch(`${base}/api/reset`, { method: 'POST', headers: own })).status, 200);
  near(ledger(), before);
});
