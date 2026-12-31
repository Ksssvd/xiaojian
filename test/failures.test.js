// 失败原因留在对话里：重启后还在、能重试、不漏 Key 和报错原文、不混进发给模型的内容。用本机假模型，不联网
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-fail-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.XIAOJIAN_LOCAL_TOKEN = 'fail-tok';
process.env.XIAOJIAN_SHARE_PORT = '3999'; // 正在演示，才有访客
process.env.DASHSCOPE_API_KEY = 'sk-fail-key-11111111';
process.env.MODEL_ID = 'bailian:m';

const seen = [];
let queue = [];
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    seen.push(JSON.parse(body));
    const act = queue.shift() || { text: '好的。' };
    if (act.status) { res.writeHead(act.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: act.code || 'InternalError', message: act.message || 'boom' } })); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = act.call ? { tool_calls: [{ index: 0, id: `c${seen.length}`, function: { name: act.call, arguments: '{}' } }] } : { content: act.text };
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: act.call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise((r) => model.listen(0, '127.0.0.1', r));
process.env.DASHSCOPE_BASE_URL = `http://127.0.0.1:${model.address().port}`;

const { startServer, stopServer } = await import('../server/index.js');
const { session, snapshot } = await import('../server/state.js');
const { readLibrary, applyLibrary, flushLibrary } = await import('../server/library.js');
const { plainError, explainFailure, QUOTA_MSG } = await import('../server/apiErrors.js');
const { prepareMessages } = await import('../server/conversation.js');
const base = `http://127.0.0.1:${await startServer({ port: 0, host: '127.0.0.1' })}`;
after(async () => { model.closeAllConnections(); model.close(); await stopServer(); });

const own = { 'content-type': 'application/json', 'x-xiaojian-local': 'fail-tok' };
const guest = { 'content-type': 'application/json' };
const post = async (url, body, headers = own) => { const r = await fetch(base + url, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
const until = async (ok) => { const t0 = Date.now(); while (!ok()) { if (Date.now() - t0 > 15000) throw new Error('等太久了'); await new Promise((r) => setTimeout(r, 15)); } };
const say = async (message, headers) => { assert.equal((await post('/api/chat', { message }, headers)).status, 200); await until(() => !session.busy); };
const errors = (chat = session.chat) => chat.filter((c) => c.role === 'error');

test('Key 无效：原因留在对话里，重启后还在；重试成功后收起按钮，错误不发给模型', async () => {
  queue = [{ status: 401, code: 'InvalidApiKey', message: 'Incorrect API key sk-fail-key-11111111' }];
  await say('去掉停顿');
  const [item] = errors();
  assert.match(item.text, /API Key 无效/);
  assert.equal(item.settings, true);
  assert.ok(!JSON.stringify(session.chat).includes('sk-fail'));

  flushLibrary();
  applyLibrary(readLibrary()); // 重开应用
  assert.deepEqual(errors(snapshot().chat), [item]);

  assert.equal((await post('/api/retry', { id: item.id }, guest)).status, 404, '访客不能重试主人的');
  assert.equal((await post('/api/retry', { id: item.id })).status, 200);
  await until(() => !session.busy);
  assert.equal(session.chat.filter((c) => c.role === 'user').length, 1, '不重复显示用户那句话');
  assert.match(session.chat.filter((c) => c.role === 'agent').at(-1).text, /好的/);
  assert.equal(errors()[0].retry, undefined);
  assert.equal((await post('/api/retry', { id: item.id })).status, 404, '不能重复重试');
  const sent = JSON.stringify(seen.at(-1).messages.filter((m) => m.role !== 'system'));
  assert.match(sent, /去掉停顿/);
  assert.ok(!/API Key|无效|没有做完/.test(sent), '错误说明混进了发给模型的内容');
});

test('额度用完、做到一半服务出错：都留下原因，做完的步骤告诉模型不要重做', async () => {
  queue = [{ status: 403, code: 'AllocationQuota.FreeTierOnly', message: 'Free quota exhausted' }];
  await say('加字幕');
  assert.equal(errors().at(-1).text, QUOTA_MSG);
  queue = [{ call: 'list_media' }, { status: 400, code: 'BadThing', message: 'raw english detail' }];
  await say('调色');
  const item = errors().at(-1);
  assert.match(item.text, /模型服务出错了（BadThing）/);
  assert.ok(!item.text.includes('raw english'));
  assert.equal(errors().filter((e) => e.retry).length, 1, '说了新的话以后，旧的那句不再给重试');
  await post('/api/retry', { id: item.id });
  await until(() => !session.busy);
  assert.match(JSON.stringify(seen.at(-1).messages), /已经做完的步骤不要重做/);
});

test('没填 Key：也留下原因和用户说的话；访客的失败只有访客看得到，不让访客去改 Key', async () => {
  const key = process.env.DASHSCOPE_API_KEY;
  await post('/api/settings', { DASHSCOPE_API_KEY: '' });
  await say('没有 Key 的时候');
  assert.equal(session.chat.filter((c) => c.role === 'user').at(-1).text, '没有 Key 的时候');
  assert.match(errors().at(-1).text, /缺少阿里百炼 API Key/);
  const mine = errors().length;
  await say('访客说的', guest);
  assert.equal(errors().length, mine);
  assert.match(errors(session.guestChat)[0].text, /^暂时用不了，请联系发链接给你的人$/);
  assert.ok(!errors(session.guestChat)[0].settings);
  await post('/api/settings', { DASHSCOPE_API_KEY: key });
});

test('转写失败：留在对话里并能重试；再失败不堆成一串', async () => {
  const bad = path.join(TMP, 'bad.mp4');
  fs.writeFileSync(bad, 'x');
  const v = { id: 's50', kind: 'source', origin: 'import', name: 'API Key 与 reconnect.mp4', path: bad, url: '/x', hasAudio: true, status: 'error', error: 'x' };
  session.videos.set('s50', v);
  await post('/api/settings', {}); // 保存设置会重新转写失败的素材
  await until(() => v.status === 'error');
  const item = errors().at(-1);
  assert.equal(item.text, '【API Key 与 reconnect.mp4】处理时出错了，这一步没有做完');
  assert.ok(!item.settings, '文件名不能影响原因判断');
  assert.ok(!/ffmpeg|moov|Invalid data/i.test(item.text));
  await post('/api/retry', { id: item.id });
  await until(() => v.status === 'error');
  assert.equal(errors().filter((e) => e.video === 's50' && e.retry).length, 1);
  session.videos.delete('s50');
});

test('报错翻译：断网、磁盘满、命令行输出、Key 都不把原文给用户；网页版指到 .env', () => {
  assert.match(plainError('fetch failed'), /检查网络/);
  assert.match(plainError('连接转写服务失败: getaddrinfo ENOTFOUND dashscope.aliyuncs.com'), /检查网络/);
  assert.match(plainError('ENOSPC: no space left on device'), /磁盘/);
  assert.equal(plainError('ffmpeg 退出码 1:\nfoo'), plainError('Processing failed'));
  assert.ok(!plainError('出错了 sk-abcdef123456').includes('abcdef'));
  assert.equal(plainError('模型服务很久没有响应。已经自动重试了 2 次，请稍后再发一次'), '模型服务很久没有响应。已经自动重试了 2 次，请稍后再发一次');
  const web = explainFailure('缺少火山方舟 API Key：请在「设置」里填写', { canSet: false });
  assert.match(web.text, /\.env/);
  assert.equal(web.settings, false);
});

test('失败后接着说话：两句合成一条，不连着发两条用户消息', () => {
  const U = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
  const out = prepareMessages([U('第一句'), U('第二句')]);
  assert.equal(out.length, 1);
  assert.match(JSON.stringify(out), /第一句.*第二句/);
});

test('长对话压缩后，重试备注不会变成用户的要求', () => {
  const U = (...texts) => ({ role: 'user', content: texts.map((text) => ({ type: 'text', text })) });
  const note = '[系统备注：已经做完的步骤不要重做\n]\n\n';
  const big = Array.from({ length: 8 }, () => [{ role: 'assistant', content: [{ type: 'text', text: '长'.repeat(20000) }] }, U('下一步')]).flat();
  const head = JSON.stringify(prepareMessages([U('去掉停顿'), U(`${note}去掉停顿`), ...big])[0]);
  assert.match(head, /去掉停顿/);
  assert.ok(!head.includes('不要重做'));
});

test('代码成片导出字幕：按真实配音长度算，不拉长到整条视频', async () => {
  const { finalSrt } = await import('../server/editor.js');
  session.videos.set('v90', { id: 'v90', kind: 'output', path: '/x', width: 1080, height: 1920, duration: 30, codefilm: 'c1', codefilmSnapshot: { narration: '第一句话讲开场，第二句话讲结尾。', duration: 30, audioDur: 10 } });
  const was = session.final;
  session.final = { videoId: 'v90' };
  assert.match(finalSrt().trim().match(/--> (\S+)/g).at(-1), /00:00:10/);
  session.final = was;
  session.videos.delete('v90');
});
