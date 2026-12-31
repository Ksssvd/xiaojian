// 百炼账号欠费和免费额度用完是两回事：对话、写稿、转写、检测 Key 都要说对；访客看不到充值的话。全用本机假服务，不联网
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-arrears-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.XIAOJIAN_LOCAL_TOKEN = 'arrears-tok';
process.env.XIAOJIAN_SHARE_PORT = '3999'; // 正在演示，才有访客
process.env.DASHSCOPE_API_KEY = 'sk-arrears-key-11111111';
process.env.MODEL_ID = 'bailian:m';
process.env.TRANSCRIBE_PROVIDER = 'cloud';

const ARREARAGE = { code: 'Arrearage', message: 'Access denied, please make sure your account is in good standing. For details, see: https://help.aliyun.com/zh/model-studio/error-code#overdue-payment' };
const FREE = { code: 'AllocationQuota.FreeTierOnly', message: 'The free tier of the model has been exhausted. If you wish to continue access the model on a paid basis, please disable the "use free tier only" mode in the management console.' };
let bad = [400, ARREARAGE];
let call = null; // 对话第一步先让 AI 调这个工具
const seen = [];
const service = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const ask = body ? JSON.parse(body) : {};
    if (ask.stream && call !== null) { // 带工具的那轮对话正常，工具里面的写稿请求才报错
      seen.push(body);
      const first = call;
      call = '';
      const delta = first ? { tool_calls: [{ index: 0, id: 'c1', function: { name: first, arguments: JSON.stringify({ brief: '介绍咖啡' }) } }] } : { content: '好的。' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    }
    res.writeHead(bad[0], { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.headers.upgrade ? bad[1] : { error: bad[1] })); // 转写接口的错误体没有外面那层
  });
});
service.on('upgrade', (req, socket) => {
  const body = JSON.stringify(bad[1]);
  socket.end(`HTTP/1.1 ${bad[0]} Bad\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
});
await new Promise((r) => service.listen(0, '127.0.0.1', r));
const mock = service.address().port;
process.env.DASHSCOPE_BASE_URL = `http://127.0.0.1:${mock}`;
const realRequest = https.request;
https.request = (o) => http.request({ path: o.path, headers: o.headers, host: '127.0.0.1', port: mock }); // 转写走 wss，也接到本机

const { startServer, stopServer } = await import('../server/index.js');
const { session } = await import('../server/state.js');
const { ffmpegPath } = await import('../server/media.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const { explainApiError, explainFailure, QUOTA_MSG, ARREARS_MSG, GUEST_MSG } = await import('../server/apiErrors.js');
const base = `http://127.0.0.1:${await startServer({ port: 0, host: '127.0.0.1' })}`;
after(async () => { https.request = realRequest; service.closeAllConnections(); service.close(); await stopServer(); fs.rmSync(TMP, { recursive: true, force: true }); });
setFrameRenderer({ inspect: async () => [], renderClips: async () => {}, renderCodeFilm: async () => {} });

const own = { 'x-xiaojian-local': 'arrears-tok' };
const until = async (ok) => { const t0 = Date.now(); while (!ok()) { if (Date.now() - t0 > 15000) throw new Error('等太久了'); await new Promise((r) => setTimeout(r, 15)); } };
const say = async (headers) => {
  const r = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ message: '做一条' }) });
  assert.equal(r.status, 200);
  await until(() => !session.busy);
};
const cases = [[[400, ARREARAGE], ARREARS_MSG], [[403, FREE], QUOTA_MSG]];

test('两种原因分开说；欠费不重试，也不会被限流、别家服务带偏', () => {
  assert.equal(ARREARS_MSG, '阿里百炼账号欠费了，到百炼控制台充值后再试');
  for (const [[status, e], want] of cases) {
    for (const st of [status, 0, 429]) assert.deepEqual(explainApiError(st, e.code, e.message), { message: want, fatal: true });
    assert.equal(explainApiError(status, '', e.message).message, want, '只有说明没有错误码');
    assert.deepEqual(explainFailure(want, { guest: true }), { text: GUEST_MSG, settings: false });
  }
  assert.equal(explainApiError(429, 'Throttling.AllocationQuota', 'Allocated quota exceeded').fatal, false);
  assert.match(explainApiError(403, 'AccountOverdueError', 'overdue', '火山方舟').message, /^火山方舟.*欠费/);
});

test('对话：主人看到真正的原因，访客只看到联系发链接的人', async () => {
  for (const [e, want] of cases) {
    bad = e;
    call = null;
    await say(own);
    assert.equal(session.chat.filter((c) => c.role === 'error').at(-1).text, want);
    await say({});
    assert.equal(session.guestChat.filter((c) => c.role === 'error').at(-1).text, GUEST_MSG);
  }
});

test('AI 做到一半，写稿的请求报欠费：访客界面上、发给 AI 的话里都没有充值', async () => {
  for (const [e, want] of cases) {
    bad = e;
    call = 'create_code_film';
    await say(own);
    assert.equal(session.chat.filter((c) => c.role === 'tool' && c.phase === 'error').at(-1).text, want);
    seen.length = 0;
    call = 'create_code_film';
    await say({});
    assert.equal(session.guestChat.filter((c) => c.role === 'tool' && c.phase === 'error').at(-1).text, GUEST_MSG);
    assert.equal(seen.length, 2);
    assert.match(seen[1], new RegExp(GUEST_MSG));
    assert.doesNotMatch(JSON.stringify(JSON.parse(seen[1]).messages) + JSON.stringify(session.guestChat), /充值|欠费|免费额度/);
  }
});

test('转写：连接时就被拒绝也说得出原因；素材卡片和对话一致', async () => {
  let n = 0;
  const pushed = { owner: '', guest: '' };
  const ctrl = new AbortController();
  for (const [who, h] of [['owner', own], ['guest', {}]]) {
    const r = await fetch(`${base}/api/events`, { headers: h, signal: ctrl.signal });
    const dec = new TextDecoder();
    (async () => { for await (const c of r.body) pushed[who] += dec.decode(c, { stream: true }); })().catch(() => {});
  }
  for (const [e, want] of cases) for (const headers of [own, {}]) {
    bad = e;
    const file = path.join(TMP, `${++n}.mp4`);
    execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=10', '-f', 'lavfi', '-i', 'sine=f=300', '-t', String(1 + n / 10), file]);
    const fd = new FormData();
    fd.append('files', new Blob([fs.readFileSync(file)]), '口播.mp4');
    const { videos: [{ id }] } = await (await fetch(`${base}/api/upload`, { method: 'POST', headers, body: fd })).json();
    const v = session.videos.get(id);
    await until(() => v.status === 'error');
    const mine = headers === own;
    const chat = mine ? session.chat : session.guestChat;
    const told = mine ? `连接转写服务失败：${want}` : GUEST_MSG;
    assert.equal(v.error, told);
    assert.equal(chat.filter((c) => c.role === 'error').at(-1).text, `【${v.name}】${told}`);
    // 演示时主人上传的素材访客也看得到：打开页面和实时推送里，失败原因都要换成给访客的说法
    const card = async (h) => (await (await fetch(`${base}/api/state`, { headers: h })).json()).videos.find((x) => x.id === id).error;
    assert.deepEqual([await card(own), await card({})], [told, GUEST_MSG]);
    await until(() => pushed.guest.includes(`"id":"${id}"`) && pushed.guest.split('\n').some((l) => l.includes(`"id":"${id}"`) && l.includes(GUEST_MSG)));
    assert.doesNotMatch(pushed.guest, /充值|欠费|免费额度/);
    if (mine) assert.ok(pushed.owner.includes(want));
    const { transcribe } = await import('../server/transcribe.js');
    await assert.rejects(transcribe(file, { cacheFile: path.join(TMP, `${n}.json`) }), (err) => err.message === `连接转写服务失败：${want}` && err.fatal);
  }
  ctrl.abort();
});

test('检测 Key：欠费和免费额度用完分开说', async () => {
  for (const [e, want] of cases) {
    bad = e;
    const { checks } = await (await fetch(`${base}/api/settings/check`, { method: 'POST', headers: own })).json();
    assert.deepEqual(checks.DASHSCOPE_API_KEY, { ok: false, message: want });
  }
});
