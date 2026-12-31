// 通读：模型只说"这几句应该读成什么"，删哪些、加回哪些由程序对齐原文算。模型用本机假服务，不联网
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.CLIP_WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-read-test-'));
process.env.MODEL_ID = 'bailian:m';
process.env.DASHSCOPE_API_KEY = 'sk-test';
const asked = [];
let answers = [];
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    asked.push(JSON.parse(body));
    const a = answers.shift() ?? { fixes: [] };
    if (a.hang) return stopTask();
    if (a.status) { res.writeHead(a.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 'x', message: 'x' } })); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: typeof a === 'string' ? a : JSON.stringify(a) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise((r) => model.listen(0, '127.0.0.1', r));
process.env.DASHSCOPE_BASE_URL = `http://127.0.0.1:${model.address().port}`;
after(() => { model.close(); model.closeAllConnections(); });

const { alignKept, applyReview, losesLater, parseReview, readThrough, scriptLines, splitSentences } = await import('../server/readthrough.js');
const { analyze, editDoc, protectedWords, userForbids } = await import('../server/cleanup.js');
const { createClipTools } = await import('../server/tools.js');
const { saveDraft } = await import('../server/edits.js');
const { emptyDoc } = await import('../web/edl.js');
const { session, WORKSPACE } = await import('../server/state.js');
const { ffmpegPath } = await import('../server/media.js');
const { beginTask, endTask, runInTask, stopTask } = await import('../server/task.js');
const { compose, say, seeded } = await import('./helpers/speech.mjs');
const quiet = { speech: [], blip: [] };
const read = (words, list) => list.map((i) => words[i].w).join('');
const all = (words) => words.map((_, i) => i);

test('对齐原文：一样的话说了两遍留后面那遍；拼不出来、只剩半个词就作废', () => {
  const kept = (text, want) => { const { words } = say(text); const k = alignKept(words, [0, words.length - 1], want); return k && [k, read(words, k)]; };
  assert.deepEqual(kept('一共 八张 桌子， 哦 搬走 了， 六张 桌子， 周末 排队。', '一共六张桌子，周末排队。'), [[0, 6, 7, 8, 9], '一共六张桌子，周末排队。']);
  assert.deepEqual(kept('先 放盐 再 放糖。 哎呀 反了， 先 放糖 再 放盐。', '先放糖再放盐')[0], [6, 7, 8, 9]);
  assert.deepEqual(kept('再录 一遍。 水 开 了。 水 开 了。', '水开了。')[0], [5, 6, 7]);
  assert.equal(kept('一共 八张 桌子。', '一共六张桌子'), null);
  assert.equal(kept('一共 八张 桌子。', '一共八'), null);
  assert.deepEqual(kept('这句 不要。', ''), [[], '']);
});

test('给模型看的稿子：按整句编号，剪掉的放进〔〕，带停顿；没有句号的长稿也会断开', () => {
  const { words } = say('先 放盐 再 放糖。(0.9) 哎呀 反了，(0.5) 先 放糖。');
  assert.deepEqual(scriptLines(words, splitSentences(words), new Set([4, 5])), ['1. 先放盐再放糖。（停0.9秒）', '2. 〔哎呀反了，（停0.5秒）〕先放糖。']);
  const long = say(Array.from({ length: 60 }, () => '然后 我们 继续').join(' (0.6)')).words;
  const parts = splitSentences(long);
  assert.ok(parts.length > 2);
  assert.deepEqual(parts.flatMap(({ a, b }) => Array.from({ length: b - a + 1 }, (_, k) => a + k)), all(long));
});

test('模型的回复：漏写了说好的开头会补上，抄进来的停顿标记不算，不是原话的那条作废', () => {
  const { words } = say('店里 一共 八张 桌子， 哦 六张 桌子。 周末 排队。');
  const s = splitSentences(words);
  const one = (f) => parseReview(`好的：\`\`\`json\n${JSON.stringify({ fixes: [{ from: 1, to: 1, ...f }] })}\n\`\`\``, words, s);
  assert.deepEqual(one({ head: '店里一共', text: '六张桌子。' }).fixes[0].keep, [0, 1, 5, 6]);
  assert.deepEqual(one({ head: '', text: '店里一共六张桌子。（停0.6秒）' }).fixes[0].keep, [0, 1, 5, 6]);
  for (const f of [{ text: '店里一共七张桌子。' }, { text: '店里', from: 9 }, { from: 2, to: 1, text: '' }, { text: null }]) assert.equal(one(f).fixes.length, 0, JSON.stringify(f));
  assert.throws(() => parseReview('没有要改的', words, s));
  const sec = (n) => `${words[s[n - 1].a].s.toFixed(1)} 秒处`;
  assert.deepEqual(parseReview('{"unsure":["第1句和第2句说法不一样","第1-2句"]}', words, s).unsure, [`${sec(1)}和${sec(2)}说法不一样`, sec(1)]);
});

test('用到稿子上：补删、加回都行；以前就删掉的不加回，回答和用户说不要删的不删', () => {
  const { words, duration } = say('老师 让 我 把 弓毛 拧紧， 哎 讲 反了， 放松。(0.8) 你 同意 吗？(0.6) 嗯。(0.8) 晚安， 明天 见。');
  const items = analyze(words, duration, quiet);
  const run = (cutWords, fixes, opts = {}, before = emptyDoc()) => applyReview(words, { ...emptyDoc(), cutWords }, before, fixes, { items, ...opts });
  const fix = { a: 0, b: 9, keep: [0, 1, 2, 3, 4, 9], why: '' };
  assert.deepEqual(run([6, 7, 8, 9], [fix]).doc.cutWords, [5, 6, 7, 8]); // AI 把说对的删了、说错的留着
  assert.deepEqual(run([9], [fix], {}, { ...emptyDoc(), cutWords: [9] }).doc.cutWords, [5, 6, 7, 8, 9]); // 9 是以前就删掉的
  assert.deepEqual(run([9], [fix], { cutOnly: true }).doc.cutWords, [5, 6, 7, 8, 9]);
  assert.deepEqual(run([], [{ a: 13, b: 13, keep: [], why: '' }]).refused, [[13, 13]]);
  assert.deepEqual(run([], [{ a: 14, b: 16, keep: [], why: '' }], { request: '结尾那句“明天见”不要删' }).doc.cutWords, []);
  assert.deepEqual(run([], [{ a: 14, b: 16, keep: [], why: '' }], { request: '把“明天见”删掉' }).doc.cutWords, [14, 15, 16]);
  assert.ok(userForbids('那句晚安明天见要留着', words, [14, 16]));
  assert.ok(!userForbids('重录的只留最后一遍晚安明天见', words, [14, 16]));
});

test('用户说不要删的，没加引号、换个说法、连着说两句都算数；说的是别处、是要删的不算', () => {
  const { words } = say('今天 只开 半天。 下午 停业， 明天 照常。 呃， 八点 一刻， 哦 九点 集合。');
  const held = (text) => read(words, [...protectedWords(text, words)]);
  for (const t of ['下午停业不要删，其他的帮我剪一下', '别删下午停业那句', '不要把下午停业那句删了', '下午停业必须留', '把呃删掉但是下午停业不要删', '“下午停业”不要删', '下午停业那句别动，把九点删掉']) assert.equal(held(t), '下午停业，', t);
  assert.equal(held('结尾那句集合别删'), '集合。');
  assert.equal(held('下午停业，明天照常不要删'), '下午停业，明天照常。');
  assert.equal(held('那个呃不要删'), '呃，');
  for (const t of ['把下午停业删掉其余不要动', '只删下午停业别的不要动', '除了下午停业其他都留着', '下午停业不要保留', '不要留下午停业', '下午停业不要', '中间的停顿不要动', '讲停业的部分别动太多', '重录的只留最后一遍下午停业', '']) assert.equal(held(t), '', t);
  // 通读建议整句删，里面有点名要留的：不删
  const run = (request) => applyReview(words, emptyDoc(), emptyDoc(), [{ a: 3, b: 6, keep: [], why: '' }], { request });
  assert.deepEqual([run('下午停业不要删，帮我清理改口').doc.cutWords, run('下午停业不要删，帮我清理改口').refused], [[], [[3, 6]]]);
  assert.equal(run('帮我清理改口').doc.cutWords.length, 4);
  // 自动删语气词、AI 自己点名删也一样
  const { words: w2, duration } = say('我 今天 呃 刚 到家， 天气 很好。');
  const edit = (keep, asked) => editDoc(emptyDoc(), w2, duration, quiet, { clean: true, cut: [{ start: w2[5].s, end: w2[6].e, text: '天气很好' }], keep, asked });
  assert.deepEqual(edit(new Set()).doc.cutWords, [2, 5, 6]);
  assert.deepEqual(edit(protectedWords('呃不要删，天气很好也留着', w2)).doc.cutWords, []);
  assert.match(edit(protectedWords('天气很好要留着', w2)).held[0].reason, /用户说了/);
});

test('通读答了一串空格或只有标点：不当成整句删掉；明写空字符串才是整句不要', () => {
  const { words } = say('今天 下雨。 停 一下。');
  const one = (text) => parseReview(JSON.stringify({ fixes: [{ why: '第2句', from: 2, to: 2, text }] }), words, splitSentences(words));
  for (const t of [' ', '\n', '。', '……', '（停0.6秒）', '〔〕']) assert.deepEqual([one(t).fixes.length, one(t).dropped.length], [0, 1], JSON.stringify(t));
  assert.deepEqual(one('').fixes[0].keep, []);
});

test('改好的话写对了、句号少写一句：把那句补进范围；多出来的不是完整一句就作废', () => {
  const { words } = say('先 看 手环。 刚才 那句 掐了。 随便 挑个 柜子。 刷 手环。');
  const s = splitSentences(words);
  const one = (f, from, to) => { const r = parseReview(JSON.stringify({ fixes: [f] }), words, s, from, to); return r.fixes[0] && read(words, r.fixes[0].keep); };
  assert.equal(one({ from: 1, to: 2, head: '', text: '随便挑个柜子。' }), '随便挑个柜子。');
  assert.equal(one({ from: 2, to: 2, head: '', text: '先看手环。' }), '先看手环。');
  assert.equal(one({ from: 1, to: 2, head: '', text: '挑个柜子。' }), undefined);
  assert.equal(one({ from: 1, to: 2, head: '', text: '随便挑个柜子。' }, 0, 2), undefined); // 那句不在这一段里
});

test('长稿分段：只能改自己看到的句子；重叠的地方两段说法不一样就保留原话', async () => {
  const { words } = say(`${Array.from({ length: 550 }, (_, i) => `今天 ${i} 出发。`).join(' ')} 明天 回家。`);
  const go = async (reply) => {
    let page = 0;
    const r = await readThrough(words, new Set(), '', async (sys, user) => {
      if (!user.includes('逐句原话：')) return '{"fixes":[]}';
      const nums = [...user.matchAll(/^(\d+)\. /gm)].map((m) => +m[1]);
      return JSON.stringify({ fixes: reply(page++, nums) });
    });
    return { ...r, gone: read(words, applyReview(words, emptyDoc(), emptyDoc(), r.fixes, {}).doc.cutWords) };
  };
  const far = await go((p) => (p === 1 ? [{ from: 1, to: 1, text: '' }] : []));
  assert.deepEqual([far.gone, far.dropped.length], ['', 1]);
  const at = (p, nums) => (p === 0 ? nums.at(-1) : p === 1 ? nums[5] : 0);
  const clash = await go((p, nums) => (at(p, nums) ? [{ from: at(p, nums), to: at(p, nums), text: p ? '出发' : '今天' }] : []));
  assert.deepEqual([clash.gone, clash.dropped.length], ['', 2]);
  const agree = await go((p, nums) => (at(p, nums) ? [{ from: at(p, nums), to: at(p, nums), text: '' }] : []));
  assert.match(agree.gone, /^今天\d+出发。$/);
  assert.equal(agree.fixes.length, 1);
});

test('复核要知道第一遍为什么改；复核答得不成样子，和断线一样用第一遍的结果', async () => {
  const { words } = say('一共 八张 桌子， 哦 六张 桌子。');
  for (const bad of ['我觉得没问题', '{"fixes":[', '{"fixes":{"n":1}}', '{"fixes":[null,{"n":1,"text":5},{"n":9,"text":"一共"},{"n":1,"text":"一共七张"}]}', '{"fixes":[{"n":1,"text":"。"}]}', 'null', '{}']) {
    const seen = [];
    const r = await readThrough(words, new Set(), '', async (_, user) => { seen.push(user); return seen.length > 1 ? bad : '{"fixes":[{"why":"八张说错了","from":1,"to":1,"head":"一共","text":"一共六张桌子。"}]}'; });
    assert.deepEqual([seen.length, r.fixes[0].keep], [2, [0, 4, 5]], bad);
    assert.match(seen[1], /八张说错了/);
  }
});

test('复核加回来的话要和它说的“少了”对得上，对不上就用第一遍的结果；再多删几个字不受限', async () => {
  const { words } = say('先把 花面 朝上， 哎 弄混 了， 朝下 放。');
  const go = async (x) => { let n = 0; const r = await readThrough(words, new Set(), '', async () => (n++ ? JSON.stringify({ fixes: [{ n: 1, ...x }] }) : '{"fixes":[{"why":"朝上说错了","from":1,"to":1,"head":"","text":"先把了，朝下放。"}]}')); return read(words, r.fixes[0].keep); };
  assert.equal(await go({ 少了: '花面', 多了: '了', text: '先把花面朝下放。' }), '先把花面朝下放。');
  assert.equal(await go({ 少了: '', 多了: '了', text: '先把朝下放。' }), '先把朝下放。');
  assert.equal(await go({ 少了: '', 多了: '哎弄混了', text: '先把花面朝上，朝下放。' }), '先把了，朝下放。');
  assert.equal(await go({ text: '先把花面朝上，朝下放。' }), '先把了，朝下放。');
});

test('复核那一下没答上来：第一遍找到的照样算数', async () => {
  const { words } = say('一共 八张 桌子， 哦 六张 桌子。');
  let n = 0;
  const r = await readThrough(words, new Set(), '', async () => { if (n++) throw new Error('断线'); return '{"fixes":[{"from":1,"to":1,"head":"一共","text":"一共六张桌子。"}]}'; });
  assert.deepEqual([n, r.fixes[0].keep], [2, [0, 4, 5]]);
});

test('稿子很长时分段看，前后有重叠，每句都看得到', async () => {
  const { words } = say(Array.from({ length: 900 }, (_, i) => `这里是 第${i} 句话。`).join(' '));
  const seen = [];
  await readThrough(words, new Set(), '', async (_, user) => { seen.push(user); return '{"fixes":[]}'; });
  assert.ok(seen.length > 1 && seen.every((x) => x.length < 5000));
  for (let i = 0; i < 900; i++) assert.ok(seen.some((x) => x.includes(`第${i}句话`)));
});

const put = (id, text) => {
  const { words, duration } = say(text);
  const file = path.join(WORKSPACE, `${id}.mp4`);
  execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=0x406080:s=160x90:r=15', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', String(duration), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
  session.videos.set(id, { id, kind: 'source', origin: 'import', name: id, path: file, url: '', status: 'ready', duration, width: 160, height: 90, fps: 15, hasAudio: true, words, language: 'zh' });
  return words;
};
const tools = Object.fromEntries(createClipTools().map((t) => [t.name, t]));
const turn = async (fn) => { beginTask(); try { return await runInTask(fn); } finally { endTask(); } };
const cutOf = (r) => session.videos.get(r.video_id).edit.doc.cutWords;

test('剪口播：要求去掉说错的才通读，改动列给 AI、不再让它核对；没要求就一次都不问', async () => {
  const words = put('s1', '集合 时间 是 三点，(0.5) 哦 看岔 了，(0.4) 四点。(0.8) 记得 带 水。');
  session.chat = [{ role: 'user', text: '说错的去掉' }];
  asked.length = 0;
  answers = [{ fixes: [{ why: '改口', from: 1, to: 1, head: '集合时间是', text: '四点。' }], unsure: ['第1句和第2句'] }, { fixes: [] }];
  const r = await turn(() => tools.trim_speech.exec({ source_id: 's1', fix_mistakes: true }));
  assert.equal(read(words, cutOf(r)), '三点，哦看岔了，');
  assert.match(r.mistakes[0], /删了 .*三点.*改口/);
  assert.equal(r.check_content, undefined);
  assert.match(r.warnings.join(), /请用户核对/);
  assert.equal(asked.length, 2);
  assert.match(JSON.stringify(asked[0].messages.at(-1).content), /这次说：说错的去掉/);
  assert.ok(asked.every((x) => !x.tools && x.enable_thinking === false));
  saveDraft(session.videos.get('s1'), emptyDoc());
  await turn(() => tools.trim_speech.exec({ source_id: 's1', clean: true, pause_over: 0.5 }));
  assert.equal(asked.length, 2);
});

test('剪口播：用户没加引号说不要删的，通读、清语气词、AI 点名删都动不了；通读没给出能用的改法要如实说', async () => {
  const words = put('s9', '今天 只开 半天。(0.5) 下午 停业， 明天 照常。(0.5) 记得 呃 带 证件。');
  session.chat = [{ role: 'user', text: '下午停业不要删，那个呃也留着，帮我清理改口' }];
  answers = [{ fixes: [{ why: '第2句重录', from: 2, to: 2, head: '', text: '' }, { why: '第3句读不通', from: 3, to: 3, head: '', text: ' ' }] }];
  const r = await turn(() => tools.trim_speech.exec({ source_id: 's9', clean: true, fix_mistakes: true, cut: [{ start: words[3].s, end: words[4].e, text: '下午停业' }] }));
  assert.deepEqual(cutOf(r), []);
  assert.match(r.kept_back[0].reason, /用户说了不要删/);
  assert.match(r.not_fixed.join(), /秒处.*读不通/);
  session.chat = [{ role: 'user', text: '说错的去掉' }];
});

test('保险：改口后说的算，不能删了后说的、留下先说的', () => {
  // [ ] 里是要删的；返回哪两处说法不一样
  const look = (text, request = '') => {
    const { words } = say(text.replace(/[[\]]/g, ''));
    const marks = []; let off = false;
    for (const t of text.replace(/\([\d.]+\)/g, ' ').trim().split(/\s+/)) { if (t.startsWith('[')) off = true; marks.push(off); if (t.endsWith(']')) off = false; }
    const gone = marks.flatMap((x, i) => (x ? [i] : []));
    const runs = gone.reduce((out, i) => { if (out.at(-1)?.[1] === i - 1) out.at(-1)[1] = i; else out.push([i, i]); return out; }, []);
    const two = runs.map((r) => losesLater(words, r, (i) => gone.includes(i), request)).find(Boolean);
    return two ? [two.early, two.late].map(([a, b]) => words.slice(a, b + 1).map((w) => w.w).join('')) : null;
  };
  const trip = '集合 时间 是 早上 7点。 [哎， 我 把 回程 看成 去程 了， 早上 8点半 在 地铁口 见，] 到了 以后 先 签到。';
  assert.deepEqual(look(trip), ['集合时间是早上7点。', '早上8点半在地铁口见，']);
  for (const t of [
    '入门款 三百， [呃， 说错 了， 入门款 五百，] 就 够用 了。', '每户 领 三包， [哎 是 按斤 发 的， 三斤 种子。]', '船 是 七点 四十， [哎 看反 了， 七点 十四分 开，] 别 迟到。',
    '周六 去 爬山。 [哦 不是， 周日 去 爬山。]', '先 领 手套 再 签到， [等等， 反 了， 先 签到 再 领 手套。]', '我们 在 东门， [记错 了， 西门，] 见面。',
    '找 张 老师 报名， [哎 不对， 找 李 老师 报名。]', '我 今天 不去 了。 [哎 说反 了， 我 今天 去。]',
  ]) assert.ok(look(t), t);
  // 正常改口、后面又说了一遍、前面完整后面是残片、一字不差的重复、跟旁人说的话：照删
  for (const t of [
    '集合 时间 是 [早上 7点， 哎 看错 了，] 早上 8点半 见。', '店里 [八张 桌子， 不对， 七张 桌子， 又 错了，] 六张 桌子。', '周六 去 东门。 [周日 去 西门， 哎 说错 了，] 周日 去 南门。',
    '六张 桌子 周末 要 排队。 [六张 桌子 周末 要，] 记得 早来。', '记得 带 水。 [再 来 一遍。 记得 带 水。]', '集合 是 早上 7点。 [小李， 你 把 窗户 关 一下。] 带 水。',
  ]) assert.equal(look(t), null, t);
  // 用户自己定了用哪个
  for (const q of ['说错的留前一遍', '以7点为准，其他剪干净', '早上七点是对的', '8点半那句不要', '保留第一个说法']) assert.equal(look(trip, q), null, q);
  for (const q of ['剪掉废话、说错的和长停顿', '留最后一遍', '7点是说错的', '前面说错的删掉', '七点不对', '保留八点半']) assert.ok(look(trip, q), q);
});

/** 同一条素材会用上次通读的结果；要换一份回复就先忘掉 */
const forget = () => fs.rmSync(path.join(process.env.CLIP_WORKSPACE, 'cache'), { recursive: true, force: true });
test('剪口播：通读或 AI 自己要留错删对时，两处都留，请用户核对并带上秒数', async () => {
  const words = put('s10', '集合 时间 是 早上 7点。(0.4) 哎， 看成 去程 了， 早上 8点半 见，(0.5) 到了 先 签到。(0.5) 小李 关窗。 记得 带 水。');
  session.chat = [{ role: 'user', text: '剪掉废话和说错的' }];
  const bad = { fixes: [{ why: '看反了', from: 2, to: 2, head: '', text: '到了先签到。' }, { why: '跟旁人说', from: 3, to: 3, head: '', text: '' }] };
  answers = [bad, { fixes: [] }];
  const r = await turn(() => tools.trim_speech.exec({ source_id: 's10', fix_mistakes: true }));
  assert.equal(read(words, cutOf(r)), '小李关窗。');
  // 冲突只管到那一小句，连着的闲话照删
  const line = say('集合 是 早上 7点。 哎， 看错 了， 早上 8点半 见， 先等等 窗户 没关， 记得 带 水。').words;
  const one = applyReview(line, emptyDoc(), emptyDoc(), [{ a: 4, b: 15, keep: [13, 14, 15], why: 'x' }], {});
  assert.deepEqual([read(line, one.doc.cutWords), one.held.length, one.changes[0].why], ['先等等窗户没关，', 1, '']);
  assert.match(r.warnings.join(), /\d\.\d 秒「集合时间是早上7点。」和 \d\.\d 秒「早上8点半见，」.*请用户核对/);
  saveDraft(session.videos.get('s10'), emptyDoc());
  forget();
  answers = [{ fixes: [] }];
  const late = { start: words[5].s, end: words[10].e, text: read(words, [5, 6, 7, 8, 9, 10]) };
  const own = await turn(() => tools.trim_speech.exec({ source_id: 's10', fix_mistakes: true, cut: [late] }));
  assert.deepEqual(cutOf(own), []);
  assert.match(own.warnings.join(), /请用户核对/);
  // 多段拼接也一样；用户说了用前一个就照做
  forget();
  answers = [bad, { fixes: [] }];
  const joined = await turn(() => tools.cut_and_concat.exec({ segments: [{ source_id: 's10', start: 0, end: session.videos.get('s10').duration }], fix_mistakes: true }));
  assert.match(joined.warnings.join(), /请用户核对/);
  saveDraft(session.videos.get('s10'), emptyDoc());
  session.chat = [{ role: 'user', text: '7点是对的，说错的剪掉' }];
  forget();
  answers = [bad, { fixes: [] }];
  assert.match(read(words, cutOf(await turn(() => tools.trim_speech.exec({ source_id: 's10', fix_mistakes: true })))), /8点半/);
  session.chat = [{ role: 'user', text: '说错的去掉' }];
});

test('通读没答上来：照原样剪完，如实说没查成；用户点了停止就停下', async () => {
  put('s2', '集合 是 三点，(0.5) 呃 看岔 了，(0.4) 四点。(0.8) 记得 带 水。');
  for (const bad of ['我觉得没问题', { status: 400 }]) {
    saveDraft(session.videos.get('s2'), emptyDoc());
    answers = [bad];
    const r = await turn(() => tools.trim_speech.exec({ source_id: 's2', clean: true, fix_mistakes: true }));
    assert.match(r.mistakes, /没能自动查/);
    assert.equal(cutOf(r).length, 1);
  }
  const before = session.videos.size;
  answers = [{ hang: true }];
  await assert.rejects(turn(() => tools.trim_speech.exec({ source_id: 's2', fix_mistakes: true })), (e) => e.stopped);
  assert.equal(session.videos.size, before);
});

test('压到指定时长：到位以后再读一遍，只清残句，不加回删掉的；还差得远就先不读', async () => {
  const words = put('s3', '第一 点 选 豆子。(0.4) 所以 它 很 香。(0.4) 第二 点 控制 水温。(0.4) 第三 点 磨 粉 要 细 一些。');
  session.chat = [{ role: 'user', text: '剪短一点' }];
  asked.length = 0;
  answers = [{ fixes: [{ why: '没了前提', from: 1, to: 2, head: '', text: '' }] }];
  await turn(async () => {
    await tools.trim_speech.exec({ source_id: 's3', target_seconds: 1 });
    assert.equal(asked.length, 0);
    const r = await tools.trim_speech.exec({ source_id: 's3', cut_ids: ['s3:0-3'], target_seconds: session.videos.get('s3').duration - 1.3 });
    assert.equal(asked.length, 1);
    assert.match(JSON.stringify(asked[0].messages.at(-1).content), /〔第一点选豆子。（停0.4秒）〕/);
    assert.equal(read(words, cutOf(r)), '第一点选豆子。所以它很香。');
  });
});

test('多段拼接也能去掉说错的：每条素材各读一遍，从片段里挖掉', async () => {
  const a = put('s4', '水位 三米二，(0.6) 稍等 更新 了，(0.6) 三米六。(0.8) 台阶 淹 了。');
  const b = put('s5', '今天 开了 两个 闸。(0.8) 声音 很 大。');
  answers = [{ fixes: [{ why: '改口', from: 1, to: 1, head: '水位', text: '三米六。' }] }, { fixes: [] }, { fixes: [] }];
  const whole = (id, w) => ({ source_id: id, start: 0, end: w.at(-1).e + 0.3 });
  const r = await turn(() => tools.cut_and_concat.exec({ segments: [whole('s4', a), whole('s5', b)], fix_mistakes: true }));
  const map = session.videos.get(r.video_id).map;
  const left = (id, words) => words.filter((w) => map.some((m) => m.source_id === id && (w.s + w.e) / 2 >= m.start && (w.s + w.e) / 2 < m.end)).map((w) => w.w).join('');
  assert.equal(left('s4', a), '水位三米六。台阶淹了。');
  assert.equal(left('s5', b), b.map((w) => w.w).join(''));
  assert.match(r.mistakes.join(), /s4：删了/);
});

test('随机组合：模型说对了，删掉的正好是该删的；开头漏写也补得回来', () => {
  let n = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const { words, junk } = compose(seeded(seed * 7919));
    const s = splitSentences(words);
    const fixes = [];
    for (let i = 0; i < s.length; i++) {
      let j = i;
      const has = (k) => k < s.length && Array.from({ length: s[k].b - s[k].a + 1 }, (_, x) => s[k].a + x).some((x) => junk.has(x));
      if (!has(i)) continue;
      while (has(j + 1)) j++;
      j = Math.min(j + 1, s.length - 1); // 说对的那句也包进来
      const own = all(words).slice(s[i].a, s[j].b + 1).filter((x) => !junk.has(x));
      const first = own.findIndex((x, k) => k && own[k - 1] !== x - 1);
      const lead = own[0] === s[i].a && first > 0 ? own.slice(0, first) : [];
      fixes.push({ from: i + 1, to: j + 1, head: read(words, lead), text: read(words, seed % 2 ? own : own.slice(lead.length)) });
      i = j;
    }
    const got = parseReview(JSON.stringify({ fixes }), words, s);
    assert.equal(got.dropped.length, 0, `种子 ${seed}`);
    const cut = got.fixes.flatMap((f) => all(words).slice(f.a, f.b + 1).filter((x) => !f.keep.includes(x)));
    assert.equal(read(words, all(words).filter((x) => !cut.includes(x))), read(words, all(words).filter((x) => !junk.has(x))), `种子 ${seed}`);
    n += fixes.length;
  }
  assert.ok(n > 500);
});

test('随机组合：模型乱说一气，只会动它点到的那几句，每一处删改都列得出来，用户不让删的碰不到', () => {
  let cuts = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const rnd = seeded(seed * 104729);
    const { words, duration } = compose(rnd);
    const s = splitSentences(words);
    const fixes = Array.from({ length: 1 + rnd(3) }, () => {
      const i = rnd(s.length); const j = Math.min(s.length - 1, i + rnd(3));
      const text = read(words, all(words).slice(s[i].a, s[j].b + 1).filter(() => rnd(3)));
      return { from: i + 1, to: j + 1, head: rnd(4) ? '' : '乱写', text };
    });
    const hold = rnd(words.length);
    const before = { ...emptyDoc(), cutWords: [rnd(words.length)] };
    const doc = { ...emptyDoc(), cutWords: [...new Set([...before.cutWords, rnd(words.length), rnd(words.length)])] };
    const got = parseReview(JSON.stringify({ fixes }), words, s);
    const r = applyReview(words, doc, before, got.fixes, { items: analyze(words, duration, quiet), request: `“${words[hold].w}”不要删` });
    const flat = (k) => r.changes.flatMap((c) => c[k]).flatMap(([a, b]) => all(words).slice(a, b + 1));
    const now = new Set(r.doc.cutWords);
    const [was, listed, back] = [new Set(doc.cutWords), new Set(flat('cut')), new Set(flat('back'))];
    for (const i of all(words)) {
      if (now.has(i) && !was.has(i)) { cuts++; assert.ok(listed.has(i) && got.fixes.some((f) => i >= f.a && i <= f.b), `种子 ${seed}`); assert.notEqual(i, hold, `种子 ${seed}`); }
      if (!now.has(i) && was.has(i)) assert.ok(back.has(i) && !before.cutWords.includes(i), `种子 ${seed}`);
    }
  }
  assert.ok(cuts > 500, String(cuts));
});
