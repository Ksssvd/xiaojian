// 去废话、去说错重说：要不要通读由程序按用户的话定，不靠 AI 传参数。模型用本机假服务，不联网
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { asksAgain, currentAsk, goAhead, permit, readRequest, unquote, wantsReading } from '../server/intent.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-must-read-test-'));
Object.assign(process.env, {
  CLIP_WORKSPACE: path.join(TMP, 'workspace'), CLIP_CONFIG: path.join(TMP, 'config.json'),
  XIAOJIAN_LOCAL_TOKEN: 'mr-tok', XIAOJIAN_SHARE_PORT: '3999', DASHSCOPE_API_KEY: 'sk-mr-key-11111111', MODEL_ID: 'bailian:deepseek-v4.1-flash',
});
const html = fs.readFileSync(path.join(import.meta.dirname, '../web/index.html'), 'utf-8');
const BUTTONS = [...html.matchAll(/data-say="([^"]+)"/g)].map((m) => m[1]);
const ONE_STOP = BUTTONS.find((t) => t.includes('一条龙'));
const NOTE = /说错重说的地方这次没有检查成/;

let calls = []; // 主对话依次调用的工具；函数的话先算出参数
let broken = false; // 通读答不上来
let reads = 0;
const FIX = [{ why: '改口', from: 1, to: 1, head: '集合时间是', text: '四点。' }];
let fixes = FIX;
let prompts = []; // 通读时给模型的要求
let talks = [];
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const ask = JSON.parse(body);
    const send = (delta, finish) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`);
    };
    if (ask.tools) {
      talks.push(ask);
      const next = calls.shift();
      if (!next) return send({ content: '剪好了，很干净。' }, 'stop');
      return send({ tool_calls: [{ index: 0, id: `c${Math.random()}`, function: { name: next[0], arguments: JSON.stringify(typeof next[1] === 'function' ? next[1]() : next[1]) } }] }, 'tool_calls');
    }
    if (/审稿人/.test(ask.messages[0].content)) { reads++; prompts.push([ask.messages[1].content].flat().map((c) => c.text ?? c).join('')); }
    if (broken) return send({ content: '我不知道' }, 'stop');
    send({ content: /审稿人/.test(ask.messages[0].content) ? JSON.stringify({ fixes, unsure: [] }) : '{"fixes":[]}' }, 'stop');
  });
});
await new Promise((r) => { model.listen(0, '127.0.0.1', r); });
process.env.DASHSCOPE_BASE_URL = `http://127.0.0.1:${model.address().port}`;

const { startServer, stopServer } = await import('../server/index.js');
const { session, WORKSPACE } = await import('../server/state.js');
const { ffmpegPath } = await import('../server/media.js');
const { say } = await import('./helpers/speech.mjs');
const base = `http://127.0.0.1:${await startServer({ port: 0, host: '127.0.0.1' })}`;
after(async () => { model.closeAllConnections(); model.close(); await stopServer(); fs.rmSync(TMP, { recursive: true, force: true }); });

fs.mkdirSync(WORKSPACE, { recursive: true });
const file = path.join(WORKSPACE, 'a.mp4'); // 在数据目录里，访客也能看
const { words, duration } = say('集合 时间 是 三点，(0.5) 哦 看岔 了，(0.4) 四点。(0.8) 记得 带 水。');
execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=0x406080:s=160x90:r=15', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', String(duration), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
let n = 0;
let id;
beforeEach(() => { // 每个测试一条新素材
  session.videos.clear();
  id = `s${++n}`;
  session.videos.set(id, { id, kind: 'source', origin: 'upload', name: `${id}.mp4`, path: file, url: '', status: 'ready', duration, width: 160, height: 90, fps: 15, hasAudio: true, words: structuredClone(words), language: 'zh', loud: { speech: [], blip: [] } });
  Object.assign(session, { final: null, versions: [], versionIndex: -1 });
  broken = false;
  fixes = FIX;
  Object.assign(session, { chat: [], guestChat: [], older: { chat: [], guestChat: [] } });
});
const last = () => [...session.videos.keys()].filter((k) => /^v/.test(k)).at(-1);
const trim = (args = {}) => ['trim_speech', () => ({ source_id: id, ...args })];
const done = ['set_final', () => ({ video_id: last() || id })];
const talk = async (message, ...todo) => {
  [calls, reads, talks, prompts] = [todo, 0, [], []];
  const at = session.chat.length;
  const r = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-xiaojian-local': 'mr-tok' }, body: JSON.stringify({ message }) });
  assert.equal(r.status, 200);
  for (const t0 = Date.now(); session.busy; await new Promise((x) => { setTimeout(x, 15); })) assert.ok(Date.now() - t0 < 30_000, '等太久了');
  return session.chat.slice(at).filter((c) => c.role === 'agent').map((c) => c.text).join('');
};
const spoken = () => session.videos.get(last()).edit.doc.cutWords;
const results = () => { const all = talks.at(-1).messages; return JSON.stringify(all.slice(all.findLastIndex((m) => m.role === 'user')).filter((m) => m.role === 'tool')); }; // 只看这一轮的

test('听懂要不要通读：首页按钮、常见说法', () => {
  for (const t of BUTTONS) if (!/做一条/.test(t)) assert.equal(wantsReading(t), /废话/.test(t), t);
  for (const t of ['剪口播', '帮我剪一下这条口播', '把这条视频剪一下', '帮我把 s1 弄得利索一点', '不要废话', '把废话去掉但别动其他内容', '去掉废话，正文别删', '只去掉语气词和说错的地方', '说错了又改的地方只留改对的，其他原样', '别把说错的留着', '把我喊停重来的那遍剪掉就行']) assert.equal(wantsReading(t), true, t);
  for (const t of ['加字幕', '调成暖色电影感', '停顿再紧一点', '只删语气词', '把语气词和长停顿剪掉', '去废话，但别动内容', '别动内容，只加字幕', '给 s1 加个字幕就行，内容一刀都别剪', '废话不用删，只收停顿', '说错的不用管，废话去掉', '第三句字幕说错了，改成周五', '废话删得太多了，加回来一点']) assert.equal(wantsReading(t), false, t);
  for (const t of ['讲退换货的那句也删了吧', '剪掉视频开头3秒', '调换两段视频的顺序', unquote('把「这句话是我说错的」这一句删掉，再加上字幕')]) assert.equal(wantsReading(t), null, t);
  assert.ok(goAhead('可以，开始吧') && !goAhead('把第三句删掉'));
  assert.ok(asksAgain('还有说错的没剪干净') && !asksAgain(ONE_STOP));
});

test('首页“一条龙”：AI 漏传参数也通读，说错的剪掉；同一条素材再剪不重复收费，再查一遍才重读', async () => {
  const text = await talk(ONE_STOP, trim({ clean: true, pause_over: 0.5 }), trim({ pace: 'tight' }), done);
  assert.equal(reads, 1);
  assert.deepEqual(spoken(), [3, 4, 5, 6]);
  assert.doesNotMatch(text, NOTE);
  assert.match(results(), /mistakes/);
  await talk('剪掉废话', trim({ clean: true, fix_mistakes: true }), done);
  assert.equal(reads, 0, '素材没变，用上次的结果');
  assert.deepEqual(spoken(), [3, 4, 5, 6]);
  await talk('说错的还有没剪干净的，再检查一遍', trim(), done);
  assert.equal(reads, 1);
});

test('同一轮里通读后加回来的，不会又被删掉', async () => {
  await talk('去废话', trim({ clean: true }), trim({ restore: [{ start: words[3].s, end: words[3].e, text: '三点' }] }), done);
  assert.equal(reads, 1);
  assert.ok(!spoken().includes(3));
});

test('先看方案，再说“可以，开始吧”：按上一句的要求通读', async () => {
  await talk('把口播里的废话剪掉，先告诉我怎么剪');
  await talk('可以，开始吧', trim({ clean: true }), done);
  assert.equal(reads, 1);
});

test('只加字幕、只收停顿、只删语气词、别动内容：AI 多传了参数也不通读，更不说处理过', async () => {
  for (const t of ['只收一下停顿', '只删语气词', '别动内容，停顿收一收']) {
    const text = await talk(t, trim({ clean: true, fix_mistakes: true, pause_over: 0.5 }), done);
    assert.equal(reads, 0, t);
    assert.deepEqual(spoken(), [], t);
    assert.match(results(), /这次没有通读/);
    assert.doesNotMatch(text, NOTE);
  }
  await talk('加字幕', ['burn_subtitles', () => ({ video_id: id })], done);
  assert.equal(reads, 0);
  assert.ok(session.final);
});

test('多段拼接：AI 漏传也通读，挖掉说错的；只是拼起来就不读', async () => {
  const join = ['cut_and_concat', () => ({ segments: [{ source_id: id, start: 0, end: duration }] })];
  await talk('拼成一条', join, done);
  assert.equal(reads, 0);
  const whole = session.videos.get(last()).duration;
  await talk('拼成一条，废话去掉', join, done);
  assert.equal(reads, 1);
  assert.ok(session.videos.get(last()).duration < whole - 0.5);
});

test('通读没成：不管 AI 怎么说，回复里都写明没检查；最多自动试两次；没成的不存，下次照样读', async () => {
  broken = true;
  const text = await talk(ONE_STOP, trim({ clean: true }), trim({ pause_over: 0.5 }), trim({ pace: 'tight' }), done);
  assert.equal(reads, 2);
  assert.match(text, NOTE);
  assert.match(results(), /不能说已经剪干净/);
  broken = false;
  assert.doesNotMatch(await talk(ONE_STOP, trim({ clean: true }), done), NOTE);
  assert.equal(reads, 1);
  assert.deepEqual(spoken(), [3, 4, 5, 6]);
});

test('AI 没剪就想定稿：挡一次；还是不剪，就写明没检查', async () => {
  const subs = ['burn_subtitles', () => ({ video_id: id })];
  assert.doesNotMatch(await talk('去废话加字幕', subs, done, trim(), done), NOTE);
  assert.equal(reads, 1);
  session.videos.delete(last());
  const text = await talk('去废话加字幕', subs, done, done);
  assert.ok(session.final);
  assert.match(text, NOTE);
});

test('存下的通读结果坏了：重新读，不影响剪', async () => {
  await talk('去废话', trim(), done);
  for (const f of fs.readdirSync(path.join(WORKSPACE, 'cache')).filter((x) => x.endsWith('.read.json'))) fs.writeFileSync(path.join(WORKSPACE, 'cache', f), '{坏');
  await talk('去废话', trim(), done);
  assert.equal(reads, 1);
});

// ---------- 用户的禁止、保留、恢复，隔几轮都算数 ----------
const seg = (a, b) => ({ start: words[a].s, end: words[b].e, text: words.slice(a, b + 1).map((w) => w.w).join('') });
const ALL = { clean: true, fix_mistakes: true };
const now = () => session.videos.get(last())?.edit.doc.cutWords || [];
const { serialize, applyLibrary } = await import('../server/library.js');
const { loadDraft, saveDraft } = await import('../server/edits.js');
const rules = (...said) => { const i = currentAsk(said); const all = said.map((t) => readRequest(unquote(t))); return permit(all.slice(i), all.slice(0, i)); };

test('听懂准不准剪：禁止、取消、只做某事优先于要剪；说过别动的，下一轮没再要求剪就还算数', () => {
  const no = { content: false, mistake: false, read: false };
  for (const said of [
    ['有说错重说的地方，别动内容，只收停顿'], ['有说错重说的地方，只收停顿'], ['说错的我自己剪，只加字幕'], ['去掉说错的，别动内容'], ['取消去废话'], ['取消去废话，只加字幕'],
    ['去废话', '取消去废话'], ['去废话', '算了，不剪了'], ['去废话', '还是别去废话了'], ['去废话', '别剪了'], ['去废话，先给我看方案', '取消去废话', '可以'], ['去废话，先给我看方案', '可以，但是别动内容'],
    ['别动内容，只收停顿', '再紧一点'], ['别动内容', '加字幕'], ['取消去废话', '再紧凑一点'], ['原话保留，去掉长停顿'], ['内容不变，收紧停顿'], ['一个字都不要删，配个字幕'], ['不剪废话，只调色'], ['只调色'],
    ['废话先留着，把停顿收一收'], ['有说错重说的地方，只收超过 1 秒的停顿'], ['加字幕'],
  ]) { const r = rules(...said); for (const k of Object.keys(no)) assert.equal(r[k], no[k], `${said.join(' ▸ ')}：${k}`); }
  for (const said of [
    [ONE_STOP], ['去废话，先给我看方案', '可以，开始吧'], ['去废话先给方案', '可以', '继续'], ['去废话，先别剪，给我看方案', '停顿也收一收', '可以，再加个字幕'], ['别动内容', '去废话吧'], ['取消去废话', '还是把废话剪掉吧'],
    ['去废话，只收超过 1 秒的停顿'], ['去废话，但「三点」这句别删'], ['去废话，三点那句话别动'], ['只剪说错的，别动内容'], ['把说错的剪掉别动其他的'], ['去废话，停顿别动'], ['取消字幕，去废话'],
  ]) { const r = rules(...said); assert.ok(r.read === true && r.content !== false && !r.hold, said.join(' ▸ ')); }
  for (const t of ['去废话，先给我看方案', '去废话先给方案', '先告诉我你打算怎么剪', '去废话，先别剪']) assert.ok(rules(t).hold && rules(t).read === false, t);
  assert.ok(!rules('先按方案剪').hold);
  assert.equal(rules('停顿别动，去废话').pause, false);
  assert.equal(rules('去废话，第3秒的停顿留着').pause, undefined);
  assert.equal(rules('去废话，语气词留着').filler, false);
  assert.deepEqual(['只剪工作人员说的话', '工作人员的话留着，说错的剪掉', '去废话'].map((t) => rules(t).scope), ['crew', 'nocrew', 'all']);
  assert.equal(rules('只剪工作人员说的话').content, false);
});

test('说了别动内容、取消、只做某事：AI 不管用哪种办法删，都删不掉', async () => {
  const tries = [trim(ALL), trim({ clean: true, cut: [seg(3, 6)] }), trim({ cut_ids: [`${'x'}`] })];
  tries[2] = trim({ get cut_ids() { return [`${id}:0-7`]; } });
  for (const t of ['有说错重说的地方，别动内容，只收停顿', '只收停顿', '去掉说错的，别动内容']) for (const x of tries) {
    await talk(t, ['trim_speech', () => ({ ...x[1](), pause_over: 0.5 })], done);
    assert.equal(reads, 0, t);
    assert.deepEqual(now(), [], t);
  }
  await talk('去废话');
  for (const t of ['取消去废话', '继续', '算了，不剪了', '再紧凑一点', '加个字幕']) {
    const text = await talk(t, ...tries, trim({ ...ALL, pause_over: 0.5 }));
    assert.equal(reads, 0, t);
    assert.deepEqual(now(), [], t);
    assert.doesNotMatch(text, NOTE);
    assert.match(results(), /什么都没剪|没有删/, t);
  }
  await talk('还是把废话剪掉吧', trim(ALL), done);
  assert.deepEqual(now(), [3, 4, 5, 6]);
});

test('只做别的事时，停顿也不能顺手收；说了停顿别动也一样', async () => {
  for (const t of ['只剪说错的', '停顿别动，去废话']) {
    await talk(t, trim({ ...ALL, pause_over: 0.3, pace: 'tight' }), done);
    assert.deepEqual(now(), [3, 4, 5, 6], t);
    assert.deepEqual(session.videos.get(last()).edit.doc.cutGaps, [], t);
    assert.match(results(), /停顿一处没动/);
  }
});

test('要先看方案：确认之前动不了，确认之后按原来的要求剪', async () => {
  const join = ['cut_and_concat', () => ({ segments: [{ source_id: id, start: 0, end: 1 }] })];
  await talk('去废话，先给我看方案', trim(ALL), join);
  assert.match(results(), /先看方案/);
  assert.equal(last(), undefined);
  await talk('停顿也收一收，加个字幕');
  await talk('可以，就这么剪', trim({ pause_over: 0.5 }), done);
  assert.equal(reads, 1);
  assert.deepEqual(now(), [3, 4, 5, 6]);
});

test('说过别删的一直留着：确认方案、换说法、再剪、重新通读、多段拼接都带着，直到点名说可以删', async () => {
  await talk('去废话，但「三点」这句别删，先给我看方案');
  await talk('可以，开始吧', trim({ ...ALL, cut: [seg(3, 3)] }), done);
  assert.ok(!now().includes(3));
  assert.equal(reads, 1);
  assert.match(prompts[0], /不能删：「三点，」/);
  assert.match(results(), /用户说了不要删/);
  for (const t of ['剪干净一点', '把废话剪掉', '再检查一遍说错的地方', '嗯', '三点能删吗？', '四点可以删', '剪到 2 秒']) {
    await talk(t, trim({ ...ALL, cut: [seg(3, 6)] }), done);
    assert.ok(!now().includes(3), t);
  }
  await talk('拼成一条', ['cut_and_concat', () => ({ segments: [{ source_id: id, start: 0, end: words[2].e + 0.01 }, { source_id: id, start: words[7].s, end: duration }] })]);
  assert.match(results(), /什么都没剪。这些话要留着/);
  await talk('三点可以删了', trim({ cut: [seg(3, 3)] }), done);
  assert.ok(now().includes(3));
});

test('别删的几种说法都算数：没加引号、分成两句、“除了…都删”', async () => {
  for (const t of ['去废话，三点别删', '去废话，三点那句，别删', '除了三点那句，其他废话都去掉', '去废话，三点要留着']) {
    session.chat = [];
    saveDraft(session.videos.get(id), { ...loadDraft(session.videos.get(id)).doc, cutWords: [] });
    await talk(t, trim(ALL), done);
    await talk('再剪干净一点', trim({ ...ALL, cut: [seg(3, 6)] }), done);
    assert.ok(!now().includes(3), t);
  }
});

test('几种说可以删的办法；说不清是哪句的，留着', async () => {
  for (const [t, ok] of [['三点不用留了，去废话', true], ['之前说要留的都可以删，去废话', true], ['「三点」也删了吧', true], ['去废话，不用太干净', false], ['可以删', false], ['三点别删，四点可以删', false], ['讲三点的那句也不要了', false]]) {
    Object.assign(session, { chat: [], final: null });
    session.videos.delete(last());
    saveDraft(session.videos.get(id), { ...loadDraft(session.videos.get(id)).doc, cutWords: [] });
    await talk('三点那句，别删');
    await talk(t, trim({ cut: [seg(3, 6)] }), done);
    assert.equal(now().includes(3), ok, t);
  }
});

test('剪掉后让加回来的：再说只剪工作人员的话、去废话，都不会用旧结果又删掉', async () => {
  await talk('去废话', trim(ALL), done);
  assert.deepEqual(now(), [3, 4, 5, 6]);
  await talk('恢复原话', trim({ restore: [seg(3, 6)], fix_mistakes: true }), done);
  assert.deepEqual(now(), []);
  fixes = [{ ...FIX[0], kind: 1 }, { why: '跟工作人员说话', from: 2, to: 2, head: '', text: '', kind: 2 }];
  await talk('只剪工作人员说的话', trim(ALL), done);
  assert.equal(reads, 1, '要找的不一样，重新读');
  assert.match(prompts[0], /只要求去掉工作人员说的话/);
  assert.deepEqual(now(), [8, 9, 10]);
  assert.match(results(), /说错重说的没有检查/);
  for (const t of ['去废话', '说错的再检查一遍', '可以，继续']) {
    await talk(t, trim(ALL), trim({ cut: [seg(3, 6)] }), done);
    assert.deepEqual(now(), [8, 9, 10], t);
  }
  await talk('「三点，哦看岔了」还是删了吧', trim({ cut: [seg(3, 6)] }), done);
  assert.deepEqual(now(), [3, 4, 5, 6, 8, 9, 10]);
});

test('只剪工作人员说的话：没恢复过也不动说错重说的；通读没标是哪种的不删', async () => {
  for (const kind of [1, undefined]) {
    fixes = [{ ...FIX[0], kind }];
    await talk('只剪工作人员说的话，再检查一遍', trim({ ...ALL, cut: [seg(3, 6)] }), done);
    assert.equal(reads, 1);
    assert.deepEqual(now(), []);
  }
});

test('用户在文字稿页自己加回来的，AI 以后也不能删；自己又删掉的就放开。刚点删又点回来的不算', async () => {
  const src = () => session.videos.get(id);
  const edit = (cutWords) => saveDraft(src(), { ...loadDraft(src()).doc, cutWords }, { byUser: true });
  edit([0]); edit([]);
  assert.deepEqual(session.chat.at(-1).back, []);
  await talk('去废话', trim(ALL), done);
  edit([]);
  await talk('去废话', trim({ ...ALL, cut: [seg(3, 6)] }), done);
  assert.deepEqual(loadDraft(src()).doc.cutWords, []);
  edit([3, 4, 5, 6]);
  await talk('去废话', trim(ALL), done);
  assert.deepEqual(loadDraft(src()).doc.cutWords, [3, 4, 5, 6]);
});

test('连着两轮说同一句“再检查一遍说错的地方”：每轮都重读，一轮里只读一次', async () => {
  await talk('去废话', trim(ALL), done);
  for (let i = 0; i < 2; i++) {
    await talk('再检查一遍说错的地方', trim(ALL), trim(ALL), done);
    assert.equal(reads, 1);
  }
});

test('聊天很长、关掉重开以后，说过别删的和加回来的还算数；另一条素材不受影响', async () => {
  await talk('「三点」别删');
  for (let i = 0; i < 310; i++) session.chat.push({ role: 'note', text: 'turn_end' });
  const saved = JSON.parse(JSON.stringify(serialize()));
  assert.ok(!saved.chat.some((c) => c.role === 'user'));
  const videos = new Map(session.videos);
  applyLibrary({ ...saved, videos: [] });
  session.videos = videos;
  await talk('去废话', trim({ ...ALL, cut: [seg(3, 6)] }), done);
  assert.ok(!now().includes(3));
  assert.equal(serialize().older.chat.length, 1, '再存一次不会重复');
});

test('点名说的是哪条素材就只管哪条；两条里都有这句、没说是哪条的，不放开', async () => {
  const other = `s${n + 500}`;
  session.videos.set(other, { ...session.videos.get(id), id: other, name: 'other.mp4', words: structuredClone(words) });
  await talk(`${id} 和 ${other} 的「三点」都别删`);
  await talk('三点可以删了', trim({ cut: [seg(3, 3)] }), done);
  assert.ok(!now().includes(3));
  await talk(`${id} 的三点可以删了`, trim({ cut: [seg(3, 3)] }), ['trim_speech', () => ({ source_id: other, cut: [seg(3, 3)] })]);
  assert.ok(loadDraft(session.videos.get(id)).doc.cutWords.includes(3));
  assert.deepEqual(loadDraft(session.videos.get(other)).doc.cutWords, []);
});

// ---------- 保留要求只管所指的那条，按身份分开，撤回删除不算放行 ----------
const twin = () => { const k = `s${n + 500}`; session.videos.set(k, { ...session.videos.get(id), id: k, name: `${k}.mp4`, words: structuredClone(words) }); return k; };
const piece = (k, a, b) => ({ source_id: k, start: words[a].s, end: words[b].e });
const mapped = (k) => session.videos.get(last()).map.filter((m) => m.source_id === k);
const has = (k, i) => mapped(k).some((m) => (words[i].s + words[i].e) / 2 > m.start && (words[i].s + words[i].e) / 2 < m.end);
const put = (cutWords, { guest = false, keep = false } = {}) => { // 走真实接口存文字稿
  const d = loadDraft(session.videos.get(id));
  const { words_hash } = JSON.parse(fs.existsSync(path.join(WORKSPACE, 'edits', `${id}.json`)) ? fs.readFileSync(path.join(WORKSPACE, 'edits', `${id}.json`)) : '{}');
  return fetch(`${base}/api/edits/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json', ...(guest ? {} : { 'x-xiaojian-local': 'mr-tok' }) }, body: JSON.stringify({ rev: d.rev, doc: { ...d.doc, cutWords }, ...(keep ? { keep, words_hash } : {}) }) }).then((r) => assert.equal(r.status, 200));
};

test('两条素材都有同一句：点名的只保护那条；没说是哪条的都留着，照样出片', async () => {
  const other = twin();
  const join = ['cut_and_concat', () => ({ segments: [piece(id, 0, 10), piece(other, 0, 2), piece(other, 7, 10)] })];
  for (const t of [`${id} 的三点别删`, '第一条的「三点」别删']) {
    session.chat = [];
    await talk(t);
    await talk('拼成一条', join, done);
    assert.ok(session.final && has(id, 3) && !has(other, 3), t);
    assert.doesNotMatch(results(), /什么都没剪|分不清/);
  }
  await talk('拼成一条', ['cut_and_concat', () => ({ segments: [piece(id, 0, 2), piece(other, 0, 10)] })]);
  assert.match(results(), /什么都没剪。这些话要留着/, '点了名的那条还是要留');

  session.chat = [];
  await talk('三点别删');
  await talk('拼成一条', join, done);
  assert.ok(has(id, 3) && has(other, 3));
  assert.match(results(), /分不清是哪条，已经补进成片/);
  assert.deepEqual(mapped(other).map((m) => m.start), mapped(other).map((m) => m.start).toSorted((a, b) => a - b), '补在原来的位置');
  await talk('去废话', trim(ALL), done);
  assert.ok(!now().includes(3));
});

test('只有一条素材里有这句：话里碰巧带了“第二条”，也还是保护它', async () => {
  const other = twin();
  session.videos.get(other).words = say('大家 好。').words;
  await talk('第二条说的三点别删');
  await talk('去废话', trim({ ...ALL, cut: [seg(3, 6)] }), done);
  assert.ok(!now().includes(3));
});

test('访客在文字稿里删了又恢复，动不了主人要留的；访客自己要留的也不绑住主人', async () => {
  await talk('三点别删');
  await put([3], { guest: true });
  await put([], { guest: true, keep: true });
  await talk('去废话', trim({ ...ALL, cut: [seg(3, 6)] }), done);
  assert.ok(!loadDraft(session.videos.get(id)).doc.cutWords.includes(3));
  assert.ok(!session.chat.some((c) => c.source) && session.guestChat.some((c) => c.source));
});

test('主人自己误删又撤回：保护还在，隔着对话撤回、退回上一版也一样；没撤回的就是放开了', async () => {
  const src = () => session.videos.get(id);
  const cutNow = () => loadDraft(src()).doc.cutWords;
  await talk('三点别删');
  await put([3]); await put([]);
  await talk('去废话', trim({ ...ALL, cut: [seg(3, 6)] }));
  assert.ok(!cutNow().includes(3));
  await put([3]);
  await talk('加个字幕');
  await put([]);
  await talk('去废话', trim({ ...ALL, cut: [seg(3, 6)] }), done);
  assert.ok(!cutNow().includes(3));

  const { renderDraft, moveVersion } = await import('../server/editor.js');
  await put([3]);
  await renderDraft(src());
  moveVersion(-1);
  assert.ok(!cutNow().includes(3));
  await talk('去废话', trim({ ...ALL, cut: [seg(3, 6)] }));
  assert.ok(!cutNow().includes(3));

  await put([3]);
  session.chat.push({ role: 'note', text: 'turn_end' });
  await talk('三点可以删了');
  await put([]);
  await talk('去废话', trim({ cut: [seg(3, 6)] }), done);
  assert.ok(cutNow().includes(3), '说过可以删的，撤回也不再保护');
});

test('说“三点可以删了，去废话”：不拿保护时的旧结果顶替，重新通读后剪掉；没变化时仍不重复收费', async () => {
  fixes = [];
  await talk('去废话，三点别删', trim(ALL), done);
  assert.equal(reads, 1);
  await talk('去废话', trim(ALL), done);
  assert.equal(reads, 0);
  fixes = FIX;
  await talk('三点可以删了，去废话', trim(ALL), done);
  assert.equal(reads, 1);
  assert.deepEqual(now(), [3, 4, 5, 6]);
});

// ---------- 没点名的只管当时有的素材；明确说了起止的优先 ----------
const { rangedOut } = await import('../server/cleanup.js');
test('听懂从哪到哪、剪掉哪一截', () => {
  const out = (t) => [...rangedOut(t, words)].sort((a, b) => a - b).join();
  const before = '0,1,2,3,4,5,6';
  for (const t of ['第二条从四点开始拼起来', '第二条从「四点」开始', '第二条从说四点的地方开始接', '第二条剪掉四点之前的内容', '把第二条四点之前的内容剪掉', '四点前面的都不要', '只留四点以后的', '第二条四点之前的删掉', '从四点到带水']) assert.equal(out(t).split(',').slice(0, 7).join(), before, t);
  assert.equal(out('四点之后的都剪掉'), '8,9,10');
  assert.equal(out('从记得开始都删掉'), '8,9,10');
  assert.equal(out('从三点到看岔了剪掉'), '3,4,5,6');
  assert.equal(out('从第3.4秒开始'), before);
  for (const t of ['从四点开始加字幕', '字幕从四点开始', '不要剪掉四点之前的内容', '四点之前的内容别删', '四点之前的停顿剪掉', '从五点开始拼', '四点之前的能删吗？', '第一条完整保留', '去废话', '按之前的方案剪']) assert.equal(out(t), '', t);
});

test('先只有第一条时说“三点别删”，后来导入的第二条不受管；明说第二条起止的照办', async () => {
  const from4 = (k) => ['cut_and_concat', () => ({ segments: [piece(id, 0, 10), piece(k, 7, 10)] })];
  for (const t of ['第一条完整保留，第二条从四点开始拼起来', '第二条剪掉四点之前的内容', '两条拼起来']) {
    session.chat = [];
    await talk('三点别删');
    const other = twin();
    await talk(t, from4(other), done);
    assert.ok(session.final && has(id, 3) && !has(other, 3), t);
    assert.doesNotMatch(results(), /什么都没剪|分不清/);
    await talk('两条拼起来', ['cut_and_concat', () => ({ segments: [piece(id, 0, 2), piece(other, 7, 10)] })]);
    assert.match(results(), /什么都没剪。这些话要留着/, '第一条的仍然要留');
    session.videos.delete(other);
  }
});

test('两条都在时说的“三点别删”没点名：明说第二条起止的让开，点过名的不让', async () => {
  const other = twin();
  const cutHead = ['trim_speech', () => ({ source_id: other, cut: [seg(0, 6)] })];
  const headGone = () => loadDraft(session.videos.get(other)).doc.cutWords;
  for (const [first, t, gone] of [['三点别删', '第二条剪掉四点之前的内容', true], ['第二条的三点别删', '第二条剪掉四点之前的内容', false], ['三点别删', '剪掉四点之前的内容', false]]) {
    session.chat = [];
    saveDraft(session.videos.get(other), { ...loadDraft(session.videos.get(other)).doc, cutWords: [] });
    await talk(first);
    await talk(t, cutHead);
    assert.equal(headGone().includes(3), gone, `${first} ▸ ${t}`);
  }
  session.chat = [];
  await talk('三点别删');
  await talk('第一条完整保留，第二条从四点开始拼起来', ['cut_and_concat', () => ({ segments: [piece(id, 0, 10), piece(other, 7, 10)] })], done);
  assert.ok(has(id, 3) && !has(other, 3));
});

test('先说“别动内容”再导入第二条：第二条不受管；旧版存下的话也只管当时有的素材', async () => {
  await talk('别动内容');
  const other = twin();
  await talk('两条拼起来', ['cut_and_concat', () => ({ segments: [piece(id, 0, 10), piece(other, 7, 10)] })]);
  assert.match(results(), /video_id/);
  const saved = JSON.parse(JSON.stringify(serialize()));
  for (const c of saved.chat) delete c.had;
  const videos = new Map(session.videos);
  applyLibrary({ ...saved });
  const old = session.chat.filter((c) => c.role === 'user').map((c) => c.had);
  session.videos = videos;
  assert.ok(old.length && old.every((h) => h.includes(id) && h.includes(other)));
});

test('分清“指位置”和“可以删”：某句前面、后面、之前、之后、从某句到某句，都不算说那句可以删', async () => {
  const { releasedWords, userAllows } = await import('../server/cleanup.js');
  for (const t of ['把三点那句前面的都删掉', '三点那句后面的都删掉', '三点之前的不要了', '三点以后可以删', '删掉三点前面的', '不用留三点前面的', '从三点开始都删掉', '删到三点', '从集合时间到三点都删掉', '从三点到看岔了都删掉',
    '三点到看岔了都可以删', '三点和看岔了之间的都删掉', '到三点为止，都删掉', '三点那句前后的停顿都删掉', '三点那句的下一句不要了', '把「三点」前面的都删掉', '“三点”那句后面，都删掉', '三点那句前面，都可以删', '三点说完之后的剪掉', '三点那句以后不用留了', '从头说到三点都删掉']) {
    assert.ok(!releasedWords(t, words).has(3), t);
    assert.equal(userAllows(t, words, [3, 3]), false, t);
  }
  for (const t of ['三点那句可以删了', '三点可以删了', '把三点删掉', '前面的三点那句删了吧', '第一条三点那句可以删了', '三点那句然后删掉', '三点那句后来不要了', '三点那句一起删了', '三点那句最后还是删了吧', '「三点」也删了吧', '三点那句和后面那句都删了', '三点和看岔了都删掉', '三点不用留了', '三点那句，可以删了', '三点那句前面的删掉，三点也删掉']) assert.ok(releasedWords(t, words).has(3), t);
});

test('连着三轮：点名“三点别删”，再说“三点那句前面的都删掉”，再去废话，三点一直留着；说“三点那句可以删了”才放开', async () => {
  const cutNow = (v) => loadDraft(session.videos.get(v)).doc.cutWords;
  for (const two of [false, true]) for (const first of ['第一条的三点别删', '第一条三点别删', '三点别删']) for (const mid of ['把三点那句前面的都删掉', '第一条三点之前的不要了', '第一条从集合时间到三点都删掉', '第一条从三点到四点都删掉']) {
    session.chat = [];
    for (const [k, v] of session.videos) if (k !== id) session.videos.delete(k); else saveDraft(v, { ...loadDraft(v).doc, cutWords: [] });
    const other = two ? twin() : null;
    if (other) saveDraft(session.videos.get(other), { ...loadDraft(session.videos.get(other)).doc, cutWords: [] });
    const why = `${two ? '两条' : '单条'}：${first} ▸ ${mid}`;
    await talk(first);
    await talk(mid, trim({ cut: [seg(0, 3)] }));
    assert.ok(!cutNow(id).includes(3), why);
    await talk('去废话，去掉说错重说', ...[id, ...(other ? [other] : [])].map((v) => ['trim_speech', () => ({ source_id: v, clean: true, fix_mistakes: true })]));
    assert.ok(!cutNow(id).includes(3), why);
    if (other && first.startsWith('第一条')) assert.ok(cutNow(other).includes(3), `${why}：第二条没说要留，照常剪`);
    await talk('第一条三点那句可以删了', trim({ cut: [seg(3, 3)] }));
    assert.ok(cutNow(id).includes(3), `${why} ▸ 可以删了`);
  }
});
