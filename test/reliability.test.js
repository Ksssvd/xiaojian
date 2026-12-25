// 0.3.1 修稳 + 0.3.2 停止：用本机假模型服务跑真的 Agent，检查换 Key、断线重试、强退恢复、访客隔离、停止。不联网
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-rel-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.CLIP_CONFIG = path.join(TMP, 'config.json');
process.env.XIAOJIAN_LOCAL_TOKEN = 'rel-tok';
process.env.DASHSCOPE_API_KEY = 'sk-old-key-11111111';
process.env.MODEL_ID = 'bailian:model-a';

// 假模型：queue 里放每次请求怎么回；每个请求都记下来
const seen = [];
let queue = [];
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    seen.push({ key: req.headers.authorization, ...JSON.parse(body) });
    const act = queue.shift() || { text: '好的。' };
    if (act.status) { res.writeHead(act.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: act.code || 'err', message: act.message || 'x' } })); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (act.raw) return res.end(act.raw);
    if (act.ping) { const t = setInterval(() => res.write(': ping\n\n'), 50); return res.on('close', () => clearInterval(t)); }
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    if (act.text) send({ choices: [{ delta: { content: act.text } }] });
    if (act.cut) return setTimeout(() => res.destroy(), 30);
    if (act.hang) return;
    for (const [i, c] of (act.calls || []).entries()) send({ choices: [{ delta: { tool_calls: [{ index: i, id: c.id || `call_${seen.length}_${i}`, function: { name: c.name, arguments: JSON.stringify(c.args || {}) } }] } }] });
    send({ choices: [{ delta: {}, finish_reason: act.calls ? 'tool_calls' : 'stop' }] });
    send({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } });
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => model.listen(0, '127.0.0.1', r));
process.env.DASHSCOPE_BASE_URL = `http://127.0.0.1:${model.address().port}`;

const { startServer, stopServer } = await import('../server/index.js');
const { session, snapshot } = await import('../server/state.js');
const { createAgent, AGENT_IDS, SESSIONS_DIR } = await import('../server/agent.js');
const { XiaojianProvider } = await import('../server/providerOptions.js');
const { prepareMessages, repairToolPairs, estimateTokens } = await import('../server/conversation.js');
const { pageOf } = await import('../server/tools.js');
const { ffmpegPath } = await import('../server/media.js');
const task = await import('../server/task.js');

const base = `http://127.0.0.1:${await startServer({ port: 0, host: '127.0.0.1' })}`;
after(async () => { model.closeAllConnections(); model.close(); await stopServer(); });

const own = { 'content-type': 'application/json', 'x-xiaojian-local': 'rel-tok' };
const guest = { 'content-type': 'application/json' };
const call = async (method, url, body, headers = own) => {
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const until = async (ok, ms = 15000) => { const t0 = Date.now(); while (!ok()) { if (Date.now() - t0 > ms) throw new Error('等太久了'); await new Promise((r) => setTimeout(r, 15)); } };
const idle = () => until(() => !session.busy);
const say = async (message, headers = own) => { const r = await call('POST', '/api/chat', { message }, headers); assert.equal(r.status, 200, JSON.stringify(r.data)); await idle(); };
const metaFile = () => path.join(SESSIONS_DIR(), AGENT_IDS.owner, 'meta.json');
const allFiles = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile());
/** 模拟听事件流的界面 */
async function listen(headers) {
  const ctrl = new AbortController();
  const events = [];
  const res = await fetch(`${base}/api/events`, { headers, signal: ctrl.signal });
  (async () => {
    let buf = '';
    try { for await (const c of res.body) { buf += Buffer.from(c).toString(); const parts = buf.split('\n\n'); buf = parts.pop(); for (const p of parts) if (p.startsWith('data: ')) events.push(JSON.parse(p.slice(6))); } } catch { /* 测试结束时断开 */ }
  })();
  await until(() => events.length > 0);
  return { events, close: () => ctrl.abort() };
}

test('换 Key、换模型后，旧对话马上用新的；Key 不写进任何会话文件，旧文件里的也会被清掉', async () => {
  await say('你好');
  assert.equal(seen.at(-1).key, 'Bearer sk-old-key-11111111');
  // 模拟 0.3.0 留下的会话：明文 Key、旧模型、缺新工具
  const meta = JSON.parse(fs.readFileSync(metaFile(), 'utf-8'));
  meta.metadata.modelConfig = { provider: 'openai', model: 'model-old', baseUrl: 'http://127.0.0.1:1', apiKey: 'sk-old-key-11111111' };
  meta.metadata.tools = meta.metadata.tools.filter((t) => !['trim_speech', 'confirm_explainer', 'add_visuals'].includes(t.name));
  fs.writeFileSync(metaFile(), JSON.stringify(meta));
  process.env.MODEL_ID = 'bailian:model-b';
  assert.equal((await call('POST', '/api/settings', { DASHSCOPE_API_KEY: 'sk-new-key-22222222' })).status, 200);
  await say('还记得我吗');
  const q = seen.at(-1);
  assert.equal(q.key, 'Bearer sk-new-key-22222222');
  assert.equal(q.model, 'model-b');
  const names = q.tools.map((t) => t.function.name);
  for (const n of ['trim_speech', 'confirm_explainer', 'add_visuals', 'edit_visual']) assert.ok(names.includes(n), `旧对话缺工具 ${n}`);
  assert.ok(q.messages.some((m) => JSON.stringify(m.content).includes('你好')), '之前的对话还在');
  await until(() => !fs.readFileSync(metaFile(), 'utf-8').includes('sk-'));
  for (const f of allFiles(process.env.CLIP_WORKSPACE)) assert.ok(!fs.readFileSync(f).includes('sk-new-key') && !fs.readFileSync(f).includes('sk-old-key'), `${f} 里有 Key`);
});

test('模型服务临时出错自动重试：503 两次、回到一半断线都能接上；Key 错误不重试、说人话', async () => {
  let n = seen.length;
  queue = [{ status: 503 }, { status: 429, code: 'Throttling' }, { text: '接上了。' }];
  await say('试一下');
  assert.equal(seen.length - n, 3);
  assert.match(session.chat.filter((c) => c.role === 'agent').at(-1).text, /接上了/);
  queue = [{ text: '我先看', cut: true }, { text: '看完了。' }];
  await say('再试');
  assert.match(session.chat.filter((c) => c.role === 'agent').at(-1).text, /我先看…\s*看完了/);
  assert.deepEqual(seen.at(-1).messages.slice(-2).map((m) => m.role), ['assistant', 'user'], '重试时带上已经说过的半句');
  assert.match(JSON.stringify(seen.at(-1).messages.slice(-2)), /我先看[\s\S]*不要再说一遍/);
  const ui = await listen(own);
  n = seen.length;
  queue = [{ status: 401, code: 'InvalidApiKey' }];
  await say('坏 Key');
  assert.equal(seen.length - n, 1);
  await until(() => ui.events.some((e) => e.type === 'turn_done'));
  const err = ui.events.filter((e) => e.type === 'error');
  assert.equal(err.length, 1);
  assert.match(err[0].message, /API Key 无效/);
  ui.close();
  await say('好了吗'); // 出错之后还能继续
});

test('连接一直没响应：到时间算断线并重试，不会永远卡住', async () => {
  queue = [{ text: '开头', hang: true }, { text: '后面。' }];
  const p = new XiaojianProvider({ apiKey: 'k', model: 'm', baseUrl: process.env.DASHSCOPE_BASE_URL }, { spec: 'bailian:m', retryWait: [10, 10], idleMs: 200 });
  let out = '';
  for await (const c of p.stream([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], {})) if (c.delta?.text) out += c.delta.text;
  assert.match(out, /开头[\s\S]*后面/);
  queue = [{ status: 500 }, { status: 500 }, { status: 500 }];
  await assert.rejects(async () => { for await (const _ of p.stream([{ role: 'user', content: [] }], {})); }, /自动重试了 2 次/);
});

test('剪到一半强退：留下的半截记录会补齐，下次照常对话', async () => {
  const U = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
  const A = (...ids) => ({ role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'trim_speech', input: {} })) });
  const R = (...ids) => ({ role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: { ok: true } })) });
  const ok = (list) => list.forEach((m, i) => {
    const need = m.role === 'assistant' ? m.content.filter((b) => b.type === 'tool_use').map((b) => b.id) : [];
    if (need.length) assert.deepEqual(list[i + 1].content.map((b) => b.tool_use_id), need);
    if (m.role === 'user' && m.content.some((b) => b.type === 'tool_result')) assert.equal(list[i - 1]?.role, 'assistant');
  });
  for (const list of [[U('剪'), A('a', 'b')], [U('剪'), A('a', 'b'), U('还在吗')], [U('剪'), A('a', 'b'), R('b'), U('嗯')], [R('x'), U('早')], [U('剪'), A('a'), R('a', 'zz'), U('好')]]) ok(repairToolPairs(list));

  // 真的 Agent：往会话文件里写一条没有结果的工具调用
  const { SessionStore } = await import('../server/sessionStore.js');
  const store = new SessionStore(SESSIONS_DIR(), { tools: [], context: {} });
  const old = await store.loadMessages(AGENT_IDS.owner);
  await store.saveMessages(AGENT_IDS.owner, [...old, U('去废话'), A('dead_1')]);
  await call('POST', '/api/settings', {}); // 重建 Agent，相当于重新打开应用
  await say('继续');
  const msgs = seen.at(-1).messages;
  const at = msgs.findIndex((m) => m.tool_calls?.[0]?.id === 'dead_1');
  assert.ok(at > 0);
  assert.equal(msgs[at + 1].role, 'tool');
  assert.equal(msgs[at + 1].tool_call_id, 'dead_1');
});

test('一步做很久也不断：单步时限放宽到 2 小时，工具做完会接着往下走', async () => {
  const { agent } = await createAgent('owner');
  assert.ok(agent.PROCESSING_TIMEOUT >= 7200_000);
  assert.ok(agent.toolTimeoutMs >= 7200_000);
});

test('长对话：旧文字稿收起、每份留最近一次；再长就合成要点，用户说过的话一条不丢；工具记录始终成对', () => {
  const big = '0.20|这个 '.repeat(3000);
  const list = [];
  for (let i = 0; i < 30; i++) {
    list.push({ role: 'user', content: [{ type: 'text', text: i === 0 ? '所有视频片尾都要保留"关注我"' : `第 ${i} 次修改要求` }] });
    list.push({ role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'read_transcript', input: { source_id: 's1' } }] });
    list.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: { ok: true, data: big } }] });
    list.push({ role: 'assistant', content: [{ type: 'text', text: '好了' }] });
  }
  const folded = prepareMessages(list);
  assert.equal(folded.filter((m) => JSON.stringify(m).includes('0.20|这个')).length, 1);
  assert.ok(JSON.stringify(folded.at(-2)).includes('0.20|这个')); // 留的是最近那次
  const tight = prepareMessages(list, { soft: 1000, hard: 20000 });
  const text = JSON.stringify(tight);
  assert.match(text, /片尾都要保留/);
  for (let i = 1; i < 30; i++) assert.ok(text.includes(`第 ${i} 次修改要求`), `丢了第 ${i} 条`);
  assert.ok(estimateTokens(text) < 24000);
  const ids = new Set(tight.flatMap((m) => m.content.filter((b) => b.type === 'tool_use').map((b) => b.id)));
  for (const m of tight) for (const b of m.content) if (b.type === 'tool_result') assert.ok(ids.has(b.tool_use_id));
  assert.equal(prepareMessages(list.slice(0, 2).concat(list.slice(2, 4))).length, 4); // 短对话原样
  assert.ok(list[2].content[0].content.data === big, '存着的原记录不能被改');
});

test('很长的文字稿分页给，接起来一个词不少', () => {
  const words = Array.from({ length: 9000 }, (_, i) => ({ w: `词${i}`, s: i * 0.3, e: i * 0.3 + 0.2 }));
  const src = { id: 's9', name: '长', duration: 2700, words };
  let at = 0;
  const got = [];
  for (let k = 0; k < 50; k++) {
    const p = pageOf(src, words, at);
    assert.ok(p.text.length <= 40_000);
    got.push(...[...p.text.matchAll(/\|(词\d+)/g)].map((m) => m[1]));
    if (!p.more) break;
    at = Number(p.more.match(/start=([\d.]+)/)[1]);
  }
  assert.deepEqual(got, words.map((w) => w.w));
});

test('访客：看不到主人的聊天、进度和本机素材，不能重置；和主人各聊各的，不串话', async () => {
  session.videos.set('s8', { id: 's8', kind: 'source', origin: 'import', name: '主人私密.mp4', path: '/x', url: '/api/media/s8', status: 'ready', duration: 3 });
  assert.equal((await call('POST', '/api/reset', {}, guest)).status, 403);
  const [me, visitor] = [await listen(own), await listen(guest)];
  queue = [{ text: '主人的回复' }];
  await say('主人的秘密安排');
  queue = [{ text: '给访客的回复' }];
  await say('访客的问题', guest);
  assert.ok(!JSON.stringify(seen.at(-1).messages).includes('主人的秘密安排'), '主人的对话进了访客的上下文');
  await until(() => visitor.events.some((e) => e.type === 'text') && visitor.events.filter((e) => e.type === 'turn_done').length === 2);
  const v = JSON.stringify(visitor.events);
  assert.ok(v.includes('给访客的回复'));
  for (const x of ['主人的秘密安排', '主人的回复', '主人私密']) assert.ok(!v.includes(x), `访客看到了：${x}`);
  assert.ok(!JSON.stringify(me.events).includes('给访客的回复'));
  const state = JSON.stringify((await call('GET', '/api/state', undefined, guest)).data);
  assert.ok(state.includes('访客的问题') && !state.includes('主人的') && !state.includes('主人私密'));
  assert.ok(!JSON.stringify(snapshot().chat).includes('访客的问题'));
  session.videos.delete('s8');
  me.close(); visitor.close();
});

test('停止：模型说到一半能停；访客停不了主人的；停完马上能发下一句，记录完整', async () => {
  queue = [{ text: '我正在想', hang: true }];
  assert.equal((await call('POST', '/api/chat', { message: '慢慢想' })).status, 200);
  await until(() => session.chat.at(-1)?.text?.includes('我正在想'));
  assert.equal((await call('POST', '/api/stop', {}, guest)).status, 403);
  const t0 = Date.now();
  assert.deepEqual((await call('POST', '/api/stop')).data, { ok: true, stopped: true });
  await idle();
  assert.ok(Date.now() - t0 < 2000);
  assert.match(session.chat.filter((c) => c.role === 'agent').at(-1).text, /我正在想[\s\S]*停下/);
  await say('换个要求');
  assert.equal((await call('POST', '/api/stop')).data.stopped, false);
});

test('停止：剪到一半 3 秒内停下，不留半成品，原来的成品和稿子不变，之后能重新剪', async () => {
  const file = path.join(TMP, 'long.mp4');
  await promisify(execFile)(ffmpegPath(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=60', '-f', 'lavfi', '-i', 'sine=f=300:d=60', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', file]);
  const words = Array.from({ length: 50 }, (_, i) => ({ w: `第${i}句。`, s: i * 1.2, e: i * 1.2 + 0.6 }));
  session.videos.set('s1', { id: 's1', kind: 'source', origin: 'import', name: 'long.mp4', path: file, url: '/api/media/s1', status: 'ready', duration: 60, width: 1920, height: 1080, fps: 30, hasAudio: true, words, loud: { speech: [], blip: [] } });
  const outs = () => [...session.videos.values()].filter((v) => v.kind === 'output').length;
  const before = outs();
  queue = [{ calls: [{ name: 'trim_speech', args: { source_id: 's1', max_pause: 0.3 } }] }];
  await call('POST', '/api/chat', { message: '去停顿' });
  await until(() => fs.existsSync(path.join(process.env.CLIP_WORKSPACE, 'tmp')) && fs.readdirSync(path.join(process.env.CLIP_WORKSPACE, 'tmp')).length > 0);
  await new Promise((r) => setTimeout(r, 300));
  const n = seen.length;
  const t0 = Date.now();
  await call('POST', '/api/stop');
  await idle();
  assert.ok(Date.now() - t0 < 3000, `停了 ${Date.now() - t0} 毫秒`);
  assert.equal(seen.length, n, '停下后不该再请求模型');
  assert.equal(outs(), before);
  assert.deepEqual(fs.readdirSync(path.join(process.env.CLIP_WORKSPACE, 'edit')).filter((f) => f !== 'final.mp4'), []);
  assert.deepEqual(fs.readdirSync(path.join(process.env.CLIP_WORKSPACE, 'tmp')), []);
  assert.equal((await call('GET', '/api/edits/s1')).data.rev, 0);
  // 界面按钮触发的出片也能停
  const doc = { cutWords: [1, 2, 3], cutGaps: [], keepGaps: [], pace: 'natural', fixes: {} };
  const { rev } = (await call('PUT', '/api/edits/s1', { rev: 0, doc })).data;
  assert.equal((await call('POST', '/api/edits/s1/render', { rev, subtitle: false })).status, 200);
  await new Promise((r) => setTimeout(r, 400));
  await call('POST', '/api/stop');
  await idle();
  assert.equal(session.final, null);
  assert.match(session.chat.filter((c) => c.role === 'agent').at(-1).text, /停下/);
  assert.equal((await call('GET', '/api/edits/s1')).data.rev, rev);
});

test('停止信号：量音量的结果不会因为停止存成错的；停不下来的步骤不拖住用户', async () => {
  const { loudGapsOf } = await import('../server/editor.js');
  const src = { ...session.videos.get('s1'), loud: undefined };
  task.beginTask();
  const p = task.runInTask(() => loudGapsOf(src));
  task.stopTask();
  await assert.rejects(p, /停止/);
  task.endTask();
  await until(() => src.loud !== undefined);
  assert.ok(src.loud && Array.isArray(src.loud.speech));
});

// ---------- 第一轮三方审查发现的问题 ----------
test('审查修复：干活时点「保存设置」，这一轮照常做完、不会一直显示忙；下一轮用新 Key', async () => {
  const ui = await listen(own);
  queue = [{ text: '想一想', hang: true }];
  await call('POST', '/api/chat', { message: '去废话' });
  await until(() => ui.events.some((e) => e.type === 'text'));
  assert.equal((await call('POST', '/api/settings', { DASHSCOPE_API_KEY: 'sk-new-key-33333333' })).status, 200);
  await call('POST', '/api/stop');
  await idle();
  await until(() => ui.events.some((e) => e.type === 'turn_done'));
  ui.close();
  queue = [];
  await say('继续');
  assert.equal(seen.at(-1).key, 'Bearer sk-new-key-33333333');
});

test('审查修复：升级后启动就清掉旧对话文件里的 Key，不等下一次对话', async () => {
  const { scrubSavedKeys } = await import('../server/sessionStore.js');
  const dir = path.join(TMP, 'old-sessions');
  fs.mkdirSync(path.join(dir, 'a'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'empty'));
  fs.writeFileSync(path.join(dir, 'a', 'meta.json'), JSON.stringify({ agentId: 'a', metadata: { modelConfig: { model: 'm', apiKey: 'sk-secret-1' }, tools: [] } }));
  scrubSavedKeys(dir);
  scrubSavedKeys(path.join(dir, 'none'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'a', 'meta.json'), 'utf-8')).metadata, { modelConfig: { model: 'm' }, tools: [] });
});

test('审查修复：访客看不到、也改不了主人做的动画项目', async () => {
  const { saveProject, loadProject } = await import('../server/explainer/project.js');
  const { editExplainer } = await import('../server/explainer/pipeline.js');
  const { setFrameRenderer } = await import('../server/explainer/render.js');
  setFrameRenderer({});
  const project = { id: 'eowner1', guest: false, status: 'checked', shots: [{ template: 'keyword', narration: '主人的稿子', params: {} }] };
  saveProject(project);
  session.videos.set('v900', { id: 'v900', kind: 'output', name: 'x', path: '/x', url: '/files/edit/x.mp4', explainer: 'eowner1', snapshot: project });
  assert.ok(!JSON.stringify(snapshot({ guest: true })).includes('v900'));
  assert.ok(!JSON.stringify(snapshot()).includes('eowner1'));
  await assert.rejects(() => editExplainer({ project_id: 'eowner1', shot_index: 1, narration: '改掉' }, { session: { ...session, guest: true } }), /找不到动画项目/);
  assert.equal(loadProject('eowner1').shots[0].narration, '主人的稿子');
  session.videos.delete('v900');
});

test('审查修复：对话再长，用户写在长消息中间的要求也不丢', () => {
  const long = `${'这是背景介绍。'.repeat(150)}千万别出现竞品名字。${'这是补充说明。'.repeat(150)}`;
  const list = [{ role: 'user', content: [{ type: 'text', text: long }] }, { role: 'assistant', content: [{ type: 'text', text: '好' }] }];
  for (let i = 0; i < 6; i++) list.push({ role: 'user', content: [{ type: 'text', text: `第 ${i} 次` }] }, { role: 'assistant', content: [{ type: 'text', text: '长'.repeat(20000) }] });
  const out = JSON.stringify(prepareMessages(list));
  assert.match(out, /更早的部分只保留/);
  assert.match(out, /千万别出现竞品名字/);
});

// ---------- 补：第一轮审查修复的针对性检查 ----------
const provider = (over = {}) => new XiaojianProvider({ apiKey: 'k', model: 'm', baseUrl: process.env.DASHSCOPE_BASE_URL }, { spec: 'bailian:m', retryWait: [10, 10], idleMs: 200, ...over });
const collect = async (p, messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]) => { const out = []; for await (const c of p.stream(messages, {})) out.push(c); return out; };

test('审查修复：工具参数只收到半截就重来，不会拿空参数去执行；末行没换行不算断线；只发保活不算有进展', async () => {
  queue = [{ raw: 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"trim_speech","arguments":"{\\"cut\\":["}}]}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n' },
    { calls: [{ id: 'c2', name: 'trim_speech', args: { cut: [] } }] }];
  const calls = (await collect(provider())).filter((c) => c.content_block?.type === 'tool_use');
  assert.deepEqual(calls.map((c) => c.content_block.id), ['c2']);
  let n = seen.length;
  queue = [{ raw: 'data: {"choices":[{"delta":{"content":"完整"}}]}\n\ndata: [DONE]' }];
  assert.equal((await collect(provider())).map((c) => c.delta?.text || '').join(''), '完整');
  assert.equal(seen.length - n, 1);
  n = seen.length;
  queue = [{ ping: true }, { text: '好' }];
  assert.equal((await collect(provider())).map((c) => c.delta?.text || '').join(''), '好');
  assert.equal(seen.length - n, 2);
});

test('审查修复：模型说太长就逐档收紧再发，不占用断线重试次数', async () => {
  const long = { status: 400, code: 'invalid_parameter_error', message: 'Range of input length should be [1, 30720]' };
  queue = [long, long, { status: 503 }, { status: 503 }, { text: '好' }];
  const list = [];
  for (let i = 0; i < 12; i++) list.push({ role: 'user', content: [{ type: 'text', text: `要求${i}` }] }, { role: 'assistant', content: [{ type: 'text', text: '长'.repeat(6000) }] });
  list.push({ role: 'user', content: [{ type: 'text', text: '继续' }] });
  const n = seen.length;
  assert.ok((await collect(provider(), list)).some((c) => c.delta?.text === '好'));
  const size = seen.slice(n).map((q) => estimateTokens(q.messages));
  assert.equal(size.length, 5);
  assert.ok(size[0] > size[1] && size[1] > size[2] && size[2] < 14_500, size.join());
  assert.match(JSON.stringify(seen.at(-1).messages), /要求0/);
});

test('审查修复：停止后这一轮的成片、稿子、动画项目都回到开始前', async () => {
  const editor = await import('../server/editor.js');
  const { saveProject, loadProject } = await import('../server/explainer/project.js');
  const { loadDraft, saveDraft } = await import('../server/edits.js');
  const src = session.videos.get('s1');
  const proj = (title) => ({ id: 'eundo1', title, status: 'checked', shots: [] });
  const add = (id, over) => { const file = path.join(process.env.CLIP_WORKSPACE, 'edit', `${id}.mp4`); fs.writeFileSync(file, id); session.videos.set(id, { id, kind: 'output', name: id, path: file, url: `/files/edit/${id}.mp4`, map: [], ...over }); return file; };
  add('v801', { explainer: 'eundo1', snapshot: proj('第一版') });
  add('v802', { explainer: 'eundo1', snapshot: proj('第二版') });
  saveProject(proj('第二版'));
  const doc = loadDraft(src).doc;
  const before = editor.markTurn();
  const file = add('v803', { explainer: 'eundo1', snapshot: proj('第三版') });
  saveProject(proj('第三版'));
  saveDraft(src, { ...doc, cutWords: [7, 8, 9] });
  assert.equal(editor.undoTurn(before), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(loadProject('eundo1').title, '第二版', '不能退过头退到第一版');
  assert.deepEqual(loadDraft(src).doc, doc);
  assert.equal(editor.undoTurn(editor.markTurn()), false, '没有可撤的就什么都不做');
  for (const id of ['v801', 'v802']) session.videos.delete(id);
});

test('审查修复：强退时成品文件没换完，重新打开会按登记的那一版补上', async () => {
  const { applyLibrary } = await import('../server/library.js');
  const keep = { ...session, videos: new Map(session.videos) };
  const edit = path.join(process.env.CLIP_WORKSPACE, 'edit');
  fs.writeFileSync(path.join(edit, 'v700.mp4'), '新的一版');
  fs.writeFileSync(path.join(edit, 'final.mp4'), '旧');
  applyLibrary({ videos: [{ id: 'v700', kind: 'output', path: path.join(edit, 'v700.mp4') }], versions: [{ videoId: 'v700' }], versionIndex: 0, final: { videoId: 'v700', url: '/x' } });
  assert.equal(fs.readFileSync(path.join(edit, 'final.mp4'), 'utf-8'), '新的一版');
  assert.equal(session.final.videoId, 'v700');
  session.videos.clear(); for (const [k, v] of keep.videos) session.videos.set(k, v);
  Object.assign(session, { final: keep.final, versions: keep.versions, versionIndex: keep.versionIndex, chat: keep.chat, guestChat: keep.guestChat, srcCount: keep.srcCount, outCount: keep.outCount, agentNotes: keep.agentNotes });
  fs.rmSync(path.join(edit, 'final.mp4'), { force: true });
});

test('审查修复：访客打不开没登记的文件和主人的成片，也不能把主人的成品退回去', async () => {
  const edit = path.join(process.env.CLIP_WORKSPACE, 'edit');
  fs.mkdirSync(path.join(edit, 'sub'), { recursive: true });
  for (const f of ['half.mp4', 'v600.mp4', 'v601.mp4', 'sub/v601.mp4']) fs.writeFileSync(path.join(edit, f), 'x');
  session.videos.set('u1', { id: 'u1', kind: 'source', origin: 'upload', name: 'u' });
  session.videos.set('v600', { id: 'v600', kind: 'output', path: path.join(edit, 'v600.mp4'), map: [{ source_id: 's1' }] });
  session.videos.set('v601', { id: 'v601', kind: 'output', path: path.join(edit, 'v601.mp4'), map: [{ source_id: 'u1' }] });
  const get = async (f) => (await fetch(`${base}/files/edit/${f}`)).status;
  assert.deepEqual([await get('half.mp4'), await get('v600.mp4'), await get('sub/v601.mp4'), await get('sub%2Fv601.mp4'), await get('v601.mp4')], [403, 403, 403, 403, 200]);
  Object.assign(session, { versions: [{ videoId: 'v601', label: 'a' }, { videoId: 'v600', label: 'b' }], versionIndex: 1 });
  assert.equal((await call('POST', '/api/versions/undo', {}, guest)).status, 403);
  Object.assign(session, { versions: [], versionIndex: -1 });
  for (const id of ['u1', 'v600', 'v601']) session.videos.delete(id);
  fs.rmSync(path.join(edit, 'sub'), { recursive: true });
});

// ---------- 第二轮三方审查发现的问题 ----------
test('二轮审查：这一轮中途才转写完、或中途定过稿，点停止都退得干净', async () => {
  const editor = await import('../server/editor.js');
  const { loadDraft, saveDraft } = await import('../server/edits.js');
  const dir = path.join(process.env.CLIP_WORKSPACE, 'edit');
  const src = { ...session.videos.get('s1'), id: 's3', words: undefined };
  const out = (id, over = {}) => { fs.writeFileSync(path.join(dir, `${id}.mp4`), id); const v = { id, kind: 'output', name: id, path: path.join(dir, `${id}.mp4`), url: '/x', width: 2, height: 2, duration: 1, edit: { source_id: 's3', words_hash: 'x', doc: loadDraft(src).doc }, ...over }; session.videos.set(id, v); return v; };
  session.videos.set('s3', src);
  let before = editor.markTurn();
  src.words = session.videos.get('s1').words; // 这时才转写完
  out('v850');
  saveDraft(src, { ...loadDraft(src).doc, cutWords: [1, 2] }, { baseId: 'v850' });
  assert.equal(editor.undoTurn(before), true);
  assert.deepEqual([loadDraft(src).doc.cutWords, loadDraft(src).baseId], [[], null]);
  // 中途定稿：定稿的留下，之后做的撤掉
  before = editor.markTurn();
  const v = out('v851');
  saveDraft(src, { ...loadDraft(src).doc, cutWords: [1] }, { baseId: 'v851' });
  editor.commitVersion(v);
  out('v852');
  saveDraft(src, { ...loadDraft(src).doc, cutWords: [1, 2, 3] }, { baseId: 'v852' });
  assert.equal(editor.undoTurn(before), true);
  assert.equal(session.final.videoId, 'v851');
  assert.equal(session.videos.has('v852'), false);
  assert.deepEqual([loadDraft(src).doc.cutWords, loadDraft(src).baseId], [[1], 'v851']);
  // 编号被别的素材的成片占了：不认
  saveDraft(src, loadDraft(src).doc, { baseId: 'v853' });
  out('v853', { edit: { source_id: 's1', words_hash: 'x', doc: loadDraft(src).doc } });
  assert.equal(loadDraft(src).baseId, null);
});

test('二轮审查：成品存不下时版本记录不变、不留半截文件；大小一样的另一版，重启也会换对', async () => {
  const editor = await import('../server/editor.js');
  const { applyLibrary } = await import('../server/library.js');
  const dir = path.join(process.env.CLIP_WORKSPACE, 'edit');
  const at = session.versionIndex, id = session.final.videoId, n = session.versions.length;
  const gone = { id: 'v860', kind: 'output', path: path.join(dir, 'none.mp4'), width: 2, height: 2, duration: 1 };
  assert.throws(() => editor.commitVersion(gone), (e) => e.code === 'disk_full');
  assert.deepEqual([session.versionIndex, session.final.videoId, session.versions.length], [at, id, n]);
  assert.equal(fs.existsSync(path.join(dir, 'final.mp4.tmp')), false);
  fs.writeFileSync(path.join(dir, 'final.mp4'), 'v859');
  const keep = { ...session, videos: new Map(session.videos) };
  applyLibrary({ videos: [{ id: 'v851', kind: 'output', path: path.join(dir, 'v851.mp4') }], versions: [{ videoId: 'v851' }], versionIndex: 0, final: { videoId: 'v851', url: '/x' } });
  assert.equal(fs.readFileSync(path.join(dir, 'final.mp4'), 'utf-8'), 'v851');
  session.videos.clear(); for (const [k, v] of keep.videos) session.videos.set(k, v);
  Object.assign(session, { final: keep.final, versions: keep.versions, versionIndex: keep.versionIndex, chat: keep.chat, guestChat: keep.guestChat, srcCount: keep.srcCount, outCount: keep.outCount, agentNotes: keep.agentNotes });
});

test('二轮审查：撤回时出错（磁盘满）也会解除忙碌，并说清楚', async () => {
  queue = [{ text: '想', hang: true }];
  await call('POST', '/api/chat', { message: '慢慢来' });
  await until(() => session.chat.at(-1)?.text?.includes('想'));
  const dir = path.join(process.env.CLIP_WORKSPACE, 'edit');
  const bad = { id: 'v870', kind: 'output', get path() { throw new Error('ENOSPC'); }, url: '/x' };
  Object.defineProperty(bad, 'path', { enumerable: false });
  session.videos.set('v870', bad);
  await call('POST', '/api/stop');
  await idle();
  assert.match(session.chat.filter((c) => c.role === 'agent').at(-1).text, /没能全部撤掉/);
  session.videos.delete('v870');
  assert.ok(fs.existsSync(dir));
  await say('还能用吗');
});

test('二轮审查：被截断的指令、不成形的指令都重来；中文超长提示也会收紧；长对话不出现连着两条用户消息', async () => {
  const one = (args, fin) => ({ raw: `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'set_final', arguments: args } }] } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: fin }] })}\n\ndata: [DONE]\n\n` });
  for (const bad of [one('', 'length'), one('null', 'tool_calls'), one('[1]', 'tool_calls')]) {
    const n = seen.length;
    queue = [bad, { text: '好' }];
    assert.ok((await collect(provider())).some((c) => c.delta?.text === '好'));
    assert.equal(seen.length - n, 2);
  }
  queue = [one('', 'tool_calls')];
  assert.ok((await collect(provider())).some((c) => c.content_block?.name === 'set_final'), '没有参数的工具照常能用');
  const n = seen.length;
  queue = [{ status: 400, code: 'InvalidParameter', message: '输入内容超过模型长度限制' }, { text: '好' }];
  await collect(provider());
  assert.equal(seen.length - n, 2);
  const list = [];
  for (let i = 0; i < 8; i++) list.push({ role: 'user', content: [{ type: 'text', text: `要求${i}` }] }, { role: 'assistant', content: [{ type: 'text', text: '长'.repeat(20000) }] });
  list.push({ role: 'user', content: [{ type: 'text', text: '继续' }] });
  const out = prepareMessages(list);
  assert.match(JSON.stringify(out[0]), /只保留用户说过的话[\s\S]*要求0/);
  out.forEach((m, i) => assert.notEqual(m.role, out[i + 1]?.role));
});
