// 剪口播准确度：重说 / 口头禅 / 强调怎么分，工具怎么拦误删，停顿和数字起点
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CLIP_WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-acc-test-'));
const { aboutSource, analyze, contentCuts, editDoc, findRepeats, LONG_PAUSE, reviewCuts, userAllows, withFixes } = await import('../server/cleanup.js');
const { createClipTools, detectionNotes, keptPage, keptSentences } = await import('../server/tools.js');
const { fixNumberStarts } = await import('../server/audioLevel.js');
const { saveDraft } = await import('../server/edits.js');
const { compileEdl, emptyDoc } = await import('../web/edl.js');
const { session, WORKSPACE } = await import('../server/state.js');
const { ffmpegPath } = await import('../server/media.js');
const { beginTask, endTask, runInTask } = await import('../server/task.js');
const { compose, say, seeded } = await import('./helpers/speech.mjs');
const quiet = { speech: [], blip: [] };

const found = (text) => { const { words, duration } = say(text); return analyze(words, duration, quiet).filter((x) => x.words).map((x) => `${x.likely} ${words.slice(x.words[0], x.words[1] + 1).map((w) => w.w).join('')}`); };

test('有意重复不算废话；前一句的结尾正好是后一句的开头，不算重说', () => {
  assert.ok(found('加油，(0.4) 加油，(0.4) 你 可以 的。').every((x) => !x.startsWith('cut')));
  assert.ok(found('这 道 题 很 简单，(0.5) 真的 这 道 题 很 简单。').every((x) => !/^(cut|ask)/.test(x)));
  assert.deepEqual(found('做饭，(0.4) 火候 真的 很 重要，(0.4) 真的 很 重要。'), ['keep 火候真的很重要，']);
  const { words } = say('关键 是 看 数据。(1) 数据 不会 骗人。');
  assert.deepEqual(findRepeats(words), []);
});

test('口头禅和正常词：单独断开的才建议删，连着后面名词的默认留；"就是｜说"拆成两截也认得', () => {
  assert.deepEqual(found('那个，(0.5) 我们 看 那个 地方 (0.8) 就是 说，(0.5) 最好 的 就是 这里。').filter((x) => /那个|就是/.test(x)), ['cut 那个，', 'keep 那个', 'cut 就是说，', 'keep 就是']);
  assert.ok(found('你 去过 吗？(0.8) 嗯，(0.2) 去过。').includes('keep 嗯，'));
});

test('正常词单独点名也不删，用户原话里说到才删；和废话写在一起时只删废话；整句删除不受影响', () => {
  const { words, duration } = say('我 记得 那个 地方 很 安静。(0.9) 后来 就 搬走 了。(0.8) 那个，(0.5) 那个 时候 还 小。');
  const run = (a, b, asked) => editDoc(emptyDoc(), words, duration, quiet, { cut: [{ start: words[a].s, end: words[b].e, text: words.slice(a, b + 1).map((w) => w.w).join('') }], asked });
  assert.deepEqual([run(2, 2).doc.cutWords, run(2, 2).held.map((h) => h.a)], [[], [2]]);
  assert.deepEqual(run(2, 2, (r) => userAllows('把“那个地方”的那个删掉', words, r)).doc.cutWords, [2]);
  assert.deepEqual([run(10, 11).doc.cutWords, run(10, 11).held.map((h) => h.a)], [[10], [11]]);
  assert.deepEqual(run(0, 5).doc.cutWords, [0, 1, 2, 3, 4, 5]);
  // 真误删了，核对清单要列出来，不能当口头禅放过
  assert.deepEqual(contentCuts(words, [2], analyze(words, duration, quiet)), [[2, 2]]);
});

test('编号只认列出来过的：检测提示的候选、现在留着的整句；自己拼的不认', () => {
  const { words, duration } = say('那个 方案 我们 试过。(0.8) 今天 给 大家 讲 三个 小 技巧。(0.9) 第一 个 不 难。');
  const run = (id, doc = emptyDoc()) => editDoc(doc, words, duration, quiet, { cut: [{ id }] }).doc.cutWords;
  assert.deepEqual(run('4-10'), [4, 5, 6, 7, 8, 9, 10]);
  for (const id of ['0-0', '4-9', '5', '3-1', '0-99', 'x-y']) assert.throws(() => run(id), /编号不对/);
  assert.deepEqual(editDoc({ ...emptyDoc(), cutWords: [1, 2, 3] }, words, duration, quiet, { restore: [{ id: '2-3' }] }).doc.cutWords, [1]);
});

test('原文和时间要指同一处：差一个字也不猜，写成别处的话就告诉它在哪；时间多写少写一截没关系', () => {
  const { words, duration } = say('今天 下午 去 北京。(0.6) 今天 下午 去 南京。');
  const run = (start, end, text) => editDoc(emptyDoc(), words, duration, quiet, { cut: [{ start, end, text }] }).doc.cutWords;
  assert.throws(() => run(words[0].s, words[3].e, '今天下午去南京。'), new RegExp(`什么都没剪.*它在 ${words[4].s.toFixed(2)}`));
  assert.throws(() => run(words[0].s, words[3].e, '今天下午来北京。'), /原文是「今天下午去北京。」/);
  assert.throws(() => run(words[0].s, words[7].e, '今天下午去'), /对不上/); // 两处都有，不知道是哪处
  assert.deepEqual(run(words[3].s, words[7].e + 0.3, '今天下午去南京'), [4, 5, 6, 7]);
});

test('两句只差一个词：不建议删，删了要核对', () => {
  const { words, duration } = say('今天 下午 去 北京。(0.6) 今天 下午 去 南京。(0.8) 说错了，(0.4) 今天 下午 去 天津。');
  const items = analyze(words, duration, quiet);
  assert.ok(items.filter((x) => x.words?.[0] === 0).every((x) => x.likely === 'ask'));
  const r = reviewCuts(words, [0, 1, 2, 3], items);
  assert.deepEqual([...r.maybe, ...r.content].map((x) => [x.a, x.b]), [[0, 3]]);
});

test('只是字面像的都不直接建议删：问答、反驳、两件事并列、明说讲错的，全留给通读看意思', () => {
  for (const t of ['我 说错了 吗？(0.6) 不是，(0.4) 我 说 的 是 价格。', '你 要 哪个？(0.5) 这个。(0.8) 好 的。', '你 要 哪个，(0.5) 嗯，(0.2) 这个，(0.5) 便宜。', '有人 说 是 看 运气，(0.5) 不是，(0.4) 是 看 努力。', '你 同意 吗，(0.4) 嗯，(0.3) 同意。',
    '我们 家 老大 爱 吃 辣，(0.3) 哎 你 别 笑，(0.3) 我们 家 老二 连 胡椒 都 嫌 辣。', '人均 一百五，(0.5) 不是 不是，(0.4) 人均 一百二。', '左手 拉住 线头，右手 从 下面 穿，(0.5) 反了，(0.3) 右手 拉住 线头，左手 从 下面 穿。']) assert.deepEqual(found(t).filter((x) => /^cut/.test(x)), [], t);
});

test('故意留的停顿不压，其他照压；之后改口不留了也能压', () => {
  const { words, duration } = say('猜猜 结果？(2) 没有 人 猜对。(0.8) 真的。(0.4) 好。');
  const r = editDoc(emptyDoc(), words, duration, quiet, { maxPause: LONG_PAUSE, keepPauses: [{ start: words[1].e, end: words[2].s }] });
  assert.deepEqual([r.doc.cutGaps.includes(1), r.doc.cutGaps.includes(4), r.doc.cutGaps.includes(5)], [false, true, false]);
  const left = (doc) => compileEdl(words, doc, duration).reduce((n, s) => n + Math.max(0, Math.min(s.end, words[2].s) - Math.max(s.start, words[1].e)), 0);
  assert.ok(left(r.doc) > 1.95);
  // 只调别的地方、又点名多留一处时，之前留着的停顿不受影响
  const more = editDoc(r.doc, words, duration, quiet, { maxPause: LONG_PAUSE, keepPauses: [{ start: words[4].e, end: words[5].s }] }).doc;
  assert.ok(left(more) > 1.95 && !more.cutGaps.includes(4));
  assert.ok(left(editDoc(r.doc, words, duration, quiet, { maxPause: 0.3 }).doc) > 1.95);
  assert.ok(left(editDoc(r.doc, words, duration, quiet, { maxPause: LONG_PAUSE, keepPauses: [], keptPauses: r.keptPauses }).doc) < 0.3);
  // 用户在文字稿页自己留的不跟着放开，要说一声
  const own = editDoc({ ...emptyDoc(), keepGaps: [1] }, words, duration, quiet, { maxPause: LONG_PAUSE, keepPauses: [] });
  assert.ok(left(own.doc) > 1.95);
  assert.match(own.warnings.join(), /自己留的/);
  assert.throws(() => editDoc(emptyDoc(), words, duration, quiet, { keepPauses: [{ start: 500, end: 501 }] }), /不是停顿/);
});

test('说好要留的停顿旁边删了一声"嗯"，之后不留了照样能收紧；有说话声的停顿一直保住', () => {
  const { words, duration } = say('我们 开始 嗯，(1.6) 然后 出发。');
  const run = (loud) => {
    const a = editDoc(emptyDoc(), words, duration, loud, { clean: true, keepPauses: [{ start: words[2].e, end: words[3].s }] });
    const b = editDoc(a.doc, words, duration, loud, { maxPause: LONG_PAUSE, keepPauses: [], keptPauses: a.keptPauses, autoGaps: a.autoGaps }).doc;
    const inGap = (doc) => compileEdl(words, doc, duration).reduce((n, s) => n + Math.max(0, Math.min(s.end, words[3].s) - Math.max(s.start, words[2].e)), 0);
    return [inGap(a.doc) > 1.5, inGap(b) > 1.5];
  };
  assert.deepEqual(run(quiet), [true, false]);
  assert.deepEqual(run({ speech: [2], blip: [] }), [true, true]);
});

test('旧成片（按 0.7 秒收过）：没要求收紧就一处停顿都不变；要求了才收，收完每处仍留换气', () => {
  const { words, duration } = say('一 二 三。(0.6) 四 五 六。(0.9) 七 八 九。(0.65) 十 十一。');
  const old = editDoc(emptyDoc(), words, duration, quiet, { maxPause: 0.7 });
  assert.deepEqual(old.doc.cutGaps, [5]);
  const next = editDoc(old.doc, words, duration, quiet, { cut: [{ start: words[0].s, end: words[0].e, text: '一' }], autoGaps: old.autoGaps });
  assert.deepEqual(next.doc.cutGaps, [5]);
  const tight = editDoc(old.doc, words, duration, quiet, { maxPause: LONG_PAUSE, autoGaps: old.autoGaps }).doc;
  assert.deepEqual(tight.cutGaps.filter((i) => i < 10), [2, 5, 8]);
  for (const i of [2, 5, 8]) {
    const left = compileEdl(words, tight, duration).reduce((n, s) => n + Math.max(0, Math.min(s.end, words[i + 1].s) - Math.max(s.start, words[i].e)), 0);
    assert.ok(left >= 0.24, String(left));
  }
});

test('检测提示分组带编号；成片剩下的句子秒数加起来等于成片；很长的成片能翻页，一句不漏', () => {
  const { words, duration } = say('我们 定 在 周三，(0.6) 不对，(0.5) 我们 定 在 周五。(1) 那个，(0.5) 记得 带 伞。');
  const src = { id: 's1', words, duration };
  const notes = detectionNotes(src, quiet);
  assert.doesNotMatch(notes, /周三/); // 说错重说的不在这里列，由通读处理
  assert.match(notes, /单独的口头禅.*\n- \[s1:9-9\]/);
  const doc = editDoc(emptyDoc(), words, duration, quiet, { cut: [{ id: '0-8' }, { id: '9-9' }], maxPause: LONG_PAUSE }).doc;
  const sum = keptSentences(src, doc).reduce((n, x) => n + Number(/\] ([\d.]+)秒/.exec(x.line)[1]), 0);
  const total = compileEdl(words, doc, duration).reduce((n, s) => n + s.end - s.start, 0);
  assert.ok(Math.abs(sum - total) < 0.4, `${sum} / ${total}`);

  const all = keptSentences({ id: 's1', ...say(Array.from({ length: 450 }, (_, i) => `第${i} 句话。`).join('(0.3)')) }, emptyDoc());
  const seen = [];
  for (let start = 0, k = 0; k < 20; k++) {
    const page = keptPage('v1', all, start, 4000);
    seen.push(...page.lines);
    if (!page.more) break;
    start = Number(/start=([\d.]+)/.exec(page.more)[1]);
  }
  assert.equal(all.length, 450);
  assert.deepEqual(seen, all.map((x) => x.line));
});

test('数字起点标晚了：往前挪到真正开始有声音的地方；停顿里没声音就不动', () => {
  const pcm = Buffer.alloc(16000 * 2 * 4);
  const tone = (a, b, amp) => { for (let i = Math.round(a * 16000); i < b * 16000; i++) pcm.writeInt16LE(Math.round(amp * Math.sin(i / 8)), i * 2); };
  tone(0, 4, 40); tone(0.2, 1, 8000); tone(1.9, 2.8, 8000); tone(3.6, 3.9, 8000);
  const words = [{ w: '生于', s: 0.2, e: 1 }, { w: '2017', s: 2.4, e: 2.8 }, { w: '3', s: 3.6, e: 3.9 }];
  const out = fixNumberStarts(words, pcm);
  assert.ok(Math.abs(out[1].s - 1.9) < 0.05, String(out[1].s));
  assert.deepEqual([out[0], out[2]], [words[0], words[2]]);
});

/** 当成一轮对话来跑 */
async function turn(fn) {
  beginTask();
  try { return await runInTask(fn); } finally { endTask(); }
}

/** 放一条无声小视频当素材，返回能直接调用的工具 */
function toolsFor(id, text) {
  const { words, duration } = say(text);
  const file = path.join(WORKSPACE, `${id}.mp4`);
  execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=0x406080:s=160x90:r=15', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', String(duration), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
  session.videos.set(id, { id, kind: 'source', origin: 'import', name: id, path: file, url: '', status: 'ready', duration, width: 160, height: 90, fps: 15, hasAudio: true, words, language: 'zh' });
  return { words, tools: Object.fromEntries(createClipTools().map((t) => [t.name, t])) };
}

test('剪口播工具：漏删的会列出来；正常词重试、换一轮也不删，用户真说过才删', async () => {
  const { words, tools } = toolsFor('s71', '我们 定 在 周三，(0.6) 不对，(0.5) 我们 定 在 周五。(1) 那个，(0.5) 记得 那个 时候 带 伞。');
  const trim = (args) => tools.trim_speech.exec({ source_id: 's71', ...args });
  const that = { start: words[11].s, end: words[11].e, text: '那个' }; // "那个时候"的"那个"
  session.chat = [{ role: 'user', text: '剪干净一点' }];
  const first = await turn(() => trim({ clean: true, pause_over: LONG_PAUSE, cut: [that] }));
  assert.deepEqual(first.not_cut.map((x) => x.id), ['s71:9-9']);
  assert.equal(first.kept_back[0].text, '那个');
  const again = await turn(async () => { await trim({ cut: [that] }); return trim({ cut: [that] }); });
  assert.equal(again.kept_back[0].text, '那个');
  session.chat.push({ role: 'user', text: '把那个时候的那个删掉' });
  const asked = await turn(() => trim({ cut_ids: ['[s71:9-9]'], cut: [that] }));
  assert.equal(asked.kept_back, undefined);
  await assert.rejects(turn(() => trim({ cut_ids: ['s99:5-8'] })), /是 s99 的/);
});

test('一轮最多剪 8 次，用完了误删的还能加回来；目标时长和次数每条素材各算各的', async () => {
  const { tools } = toolsFor('s73', '第一 点 是 选 豆子。(0.8) 第二 点 是 控制 水温。(0.8) 第三 点 是 磨 粉。');
  toolsFor('s74', '这家 店 开 了 六 年。(0.8) 咖啡 都 是 手冲。(0.8) 周一 休息。');
  await turn(async () => {
    const trim = (id, args) => tools.trim_speech.exec({ source_id: id, ...args });
    const a = await trim('s73', { target_seconds: 1 });
    assert.match(a.target, /还多/);
    assert.ok(a.kept_sentences.some((l) => l.startsWith('[s73:5-9]')));
    const b = await trim('s74', { cut_ids: ['s74:6-9'] });
    assert.equal(b.target, undefined);
    assert.equal(b.check_content[0].id, 's74:6-9');
    for (let i = 2; i < 8; i++) await trim('s73', { pause_over: i % 2 ? 0.6 : 0.5 });
    await trim('s73', { cut_ids: ['s73:5-9'] });
    await assert.rejects(trim('s73', { pause_over: 0.5 }), (e) => /不能再剪/.test(e.message) && /用 v\d+ 调用/.test(e.message));
    assert.doesNotMatch((await trim('s73', { restore_ids: ['s73:5-9'] })).removed, /水温/);
    await trim('s74', { pause_over: 0.5 });
  });
});

test('用户改过的字：核对清单、成片句子、删除清单都用改后的', async () => {
  const { tools } = toolsFor('s75', '这家 店 开 了 六 年。(0.8) 咖啡 都 是 手冲。(0.8) 周一 休息。');
  saveDraft(session.videos.get('s75'), { ...emptyDoc(), fixes: { 6: '拿铁' } });
  const r = await turn(() => tools.trim_speech.exec({ source_id: 's75', cut_ids: ['s75:6-9'], target_seconds: 0 }));
  assert.match(r.check_content[0].text, /拿铁都是手冲/);
  assert.match(r.removed, /拿铁/);
  const back = await turn(() => tools.trim_speech.exec({ source_id: 's75', restore_ids: ['s75:6-9'] }));
  assert.match(await tools.read_transcript.exec({ source_id: back.video_id }), /\[s75:6-9\].*拿铁都是手冲/);
});

test('多段拼接工具能正常返回，删掉的正文会请模型核对', async () => {
  const { words, tools } = toolsFor('s72', '第一 点 是 选 豆子。(0.8) 第二 点 是 控制 水温。(0.8) 第三 点 是 磨 粉。');
  const r = await tools.cut_and_concat.exec({ segments: [{ source_id: 's72', start: words[0].s, end: words[4].e }, { source_id: 's72', start: words[10].s, end: words.at(-1).e }] });
  assert.ok(r.video_id && r.duration > 1);
  assert.match(r.check_content[0].text, /控制水温/);
});

test('连着几个口头禅算一处：两头断开就整串删；连着正文、在回答、只是列举的不动', () => {
  const cut = (t) => found(t).filter((x) => /^cut/.test(x)).map((x) => x.slice(4)).join('');
  assert.equal(cut('搬家 很 累。 就是说， 那个，(0.7) 我 东西 多。'), '就是说，那个，');
  assert.equal(cut('所以 要 搬 的话， 就是， 呃， 单独 背 包。').replace('的话，', ''), '就是，呃，');
  for (const t of ['你 要 哪个？ 这个， 那个， 都 行。', '这个， 那个， 我 都 要。', '最 难 的 就是 那个 方案。']) assert.equal(cut(t), '', t);
});

test('用户原话只在当前要求、同一素材、明确要删这一处时才算许可', async () => {
  const text = '你 同意 吗？(0.6) 嗯。(0.8) 记得 那个 时候 带伞。(0.8) 我 找 那个 地方。';
  const { words, tools } = toolsFor('s81', text); toolsFor('s82', text);
  const at = (i) => ({ start: words[i].s, end: words[i].e, text: words[i].w });
  const run = async (chat, i = 3, id = 's81') => {
    saveDraft(session.videos.get(id), emptyDoc());
    session.chat = [].concat(chat).map((t) => ({ role: 'user', text: t }));
    const r = await turn(() => tools.trim_speech.exec({ source_id: id, cut: [at(i)], user_said: '删掉嗯' })); // 模型转述的不算
    return session.videos.get(r.video_id).edit.doc.cutWords.includes(i);
  };
  for (const t of ['回答的嗯不要删', 's82 删掉嗯', '剪干净点', '嗯', ['s81 删掉嗯', '再紧凑一点'], 's81 别动，s82 的嗯删掉', '把 s81 里所有的嗯都删掉，回答的嗯要保留', '删掉嗯']) assert.equal(await run(t), false, String(t));
  for (const t of ['s81 删掉嗯', 's82 别动，s81 的嗯删掉', '两条里所有的嗯都删掉']) assert.equal(await run(t), true, t);
  // 点名的是别条，哪怕那条里没有这个词，也不能算到这条头上
  toolsFor('s80', '今天 天气 不错。');
  assert.equal(await run('s80 的“你同意吗，嗯”那个嗯删掉'), false);
  session.videos.delete('s82');
  assert.equal(await run('s80 的嗯删掉'), false);
  assert.equal(await run('把回答的嗯删掉'), true); // 只有这一条里有
  // 同样的词有好几处：要说得出是哪一处
  assert.equal(await run('s81 把那个删掉', 5), false);
  assert.equal(await run('s81 把“那个时候”的那个删掉', 5), true);
  assert.equal(await run('s81 把“那个时候”的那个删掉', 10), false);
});

test('时间参数里夹带编号：编号不算数，照样核对原文', async () => {
  const { words, tools } = toolsFor('s83', '今天 去 北京。(0.8) 明天 去 南京。');
  const cutOf = async (cut) => session.videos.get((await turn(() => tools.trim_speech.exec({ source_id: 's83', cut: [cut] }))).video_id).edit.doc.cutWords;
  assert.deepEqual(await cutOf({ id: '3-5', start: words[0].s, end: words[0].e, text: '今天' }), [0]);
  await assert.rejects(cutOf({ id: '3-5', start: words[0].s, end: words[0].e, text: '明天' }), /对不上/);
  await assert.rejects(cutOf({ id: '3-5', text: '明天去南京' }), /时间范围不对/);
});

test('用户说只收超过几秒的停顿：门槛写低了不剪，短于它的一处不动，返回里说清', async () => {
  const { words, tools } = toolsFor('s84', '先 浇水。(0.9) 再 换盆。(2.6) 最后 晒 太阳。');
  const trim = (args) => turn(() => tools.trim_speech.exec({ source_id: 's84', ...args }));
  session.chat = [{ role: 'user', text: '只把超过两秒的空白缩到半秒以内，别的不动' }];
  await assert.rejects(trim({ pause_over: 0.5 }), /超过 2 秒/);
  session.chat = [{ role: 'user', text: 's84 只收超过 2 秒的停顿，s71 超过 3 秒的停顿才收' }];
  await assert.rejects(trim({ pause_over: 1 }), /超过 2 秒/);
  const r = await trim({ pause_over: 2 });
  assert.deepEqual(session.videos.get(r.video_id).edit.doc.cutGaps, [3]);
  assert.match(r.pauses, /1 处.*2 秒/);
  assert.ok(words[2].s - words[1].e > 0.9 - 0.01);
});

test('压时长时删了回答、问题还留着：照样列出来核对；连问题一起删的不列', async () => {
  const { tools } = toolsFor('s85', '你 觉得 贵 吗？(0.6) 不贵，(0.3) 很 值。(0.8) 店 在 路口。(0.8) 周一 休息。(0.8) 记得 预约。');
  const trim = (ids) => turn(() => { saveDraft(session.videos.get('s85'), emptyDoc()); return tools.trim_speech.exec({ source_id: 's85', cut_ids: ids, target_seconds: 2 }); });
  assert.deepEqual((await trim(['s85:4-6'])).check_content.map((x) => x.id), ['s85:4-6']);
  assert.equal((await trim(['s85:0-3', 's85:4-6'])).check_content, undefined);
  assert.equal((await trim(['s85:7-9'])).check_content, undefined);
});

test('次数用完后只能加回内容，别的都不能顺带改', async () => {
  const { tools } = toolsFor('s86', '第一 点 是 选 豆子。(0.8) 第二 点 是 控制 水温。');
  session.chat = [{ role: 'user', text: '剪一下' }];
  await turn(async () => {
    const trim = (args) => tools.trim_speech.exec({ source_id: 's86', ...args });
    for (let i = 0; i < 8; i++) await trim({ cut_ids: i ? [] : ['s86:5-9'] });
    for (const x of [{ pause_over: 0.5 }, { keep_pauses: [] }, { pace: 'tight' }, { clean: true }]) await assert.rejects(trim({ restore_ids: ['s86:5-9'], ...x }), /只传/);
    const ok = await trim({ restore_ids: ['s86:5-9'], clean: false });
    assert.deepEqual([session.videos.get(ok.video_id).edit.doc.cutWords, session.videos.get(ok.video_id).edit.doc.cutGaps], [[], []]);
  });
});

// ---------- 随机组合：每个词都知道该不该删，查"删掉的都有正当理由" ----------
const plain = (t) => t.replace(/[，。？！]/g, '');
const showCut = (words, list) => `${words.map((w, i) => (list.includes(i) ? `【${w.w}】` : w.w)).join('')}`;

test('随机组合：照着"建议删"全删，不会碰到正常内容，该删的大多删得掉', () => {
  let all = 0; let hit = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const { words, duration, junk } = compose(seeded(seed * 7919));
    const items = analyze(words, duration, quiet);
    const { doc, held } = editDoc(emptyDoc(), words, duration, quiet, { clean: true, maxPause: LONG_PAUSE, cut: items.filter((x) => x.words && x.likely === 'cut').map((x) => ({ id: x.words.join('-') })) });
    const wrong = doc.cutWords.filter((i) => !junk.has(i));
    assert.deepEqual([wrong, held], [[], []], `种子 ${seed}：${showCut(words, wrong)}`);
    const fill = [...junk].filter((i) => /^(嗯|呃|那个|就是说)/.test(words[i].w)); // 说错重说的由通读处理，见 readthrough.test.js
    all += fill.length; hit += fill.filter((i) => doc.cutWords.includes(i)).length;
  }
  assert.ok(hit / all > 0.9, `只删掉了 ${hit}/${all}`);
});

test('随机组合：停顿门槛是几秒，短于它的就一处不动，长于它的都收紧', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const rnd = seeded(seed * 15485863);
    const { words, duration } = compose(rnd);
    const over = [0.3, 0.5, 0.6, 0.8, 1][rnd(5)];
    const { doc } = editDoc(emptyDoc(), words, duration, quiet, { maxPause: over });
    const segs = compileEdl(words, doc, duration);
    words.slice(1).forEach((w, i) => {
      const len = w.s - words[i].e;
      const left = segs.reduce((n, s) => n + Math.max(0, Math.min(s.end, w.s) - Math.max(s.start, words[i].e)), 0);
      assert.ok(len > over ? left < 0.31 : Math.abs(left - len) < 0.002, `种子 ${seed}：门槛 ${over}，${len.toFixed(2)} 秒的停顿剩 ${left.toFixed(2)}`);
    });
  }
});

test('随机组合：多素材的许可只对点到名的那条、那一处有效', () => {
  const words = say('你 同意 吗？(0.6) 嗯。(0.8) 我 找 那个 地方。(0.8) 记得 那个 时候。').words;
  const list = ['s1', 's2', 's3'].map((id) => ({ id, name: `${id}.mp4`, words }));
  const spots = [['嗯', [3, 3]], ['“那个地方”的那个', [6, 6]], ['“那个时候”的那个', [9, 9]]];
  for (let seed = 1; seed <= 1500; seed++) {
    const rnd = seeded(seed * 32452843);
    const want = new Set(); const parts = [];
    for (const [k, src] of list.entries()) {
      if (!rnd(3)) continue;
      const n = rnd(spots.length); const yes = rnd(2);
      parts.push(`${rnd(2) ? src.id : `第${'一二三'[k]}条`}里${spots[n][0]}${yes ? ['删掉', '去掉', '不要了'][rnd(3)] : ['不要删', '别删', '留着', '别动'][rnd(4)]}`);
      if (yes) want.add(`${src.id}/${n}`);
    }
    const say_ = parts.join('，');
    for (const src of list) for (const [n, [, r]] of spots.entries()) assert.equal(userAllows(aboutSource(say_, src, list), words, r), want.has(`${src.id}/${n}`), `「${say_}」 ${src.id} ${spots[n][0]}`);
  }
});

test('随机组合：AI 乱填时间、原文、编号，剪掉的每个正常词都在核对清单里，而且原文确实是它写的那句', () => {
  let cuts = 0; let refused = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const rnd = seeded(seed * 104729);
    const { words, duration, junk } = compose(rnd);
    const fixes = rnd(3) ? {} : Object.fromEntries([rnd(words.length)].filter((i) => !/吗|哪个|说|觉得|以为|[？?]/.test(words[i].w)).map((i) => [i, '改过'])); // 问句、"有人说"改没了，后面的话就真不是回答或反驳了
    const shown = withFixes(words, fixes);
    const span = () => { const a = rnd(words.length); return [a, Math.min(words.length - 1, a + rnd(6))]; };
    let doc = { ...emptyDoc(), fixes };
    for (let round = 0; round < 4; round++) {
      const [a, b] = span(); const [c, d] = rnd(2) ? [a, b] : span();
      const text = shown.slice(c, d + 1).map((w) => w.w).join('');
      const cut = rnd(3) ? { start: words[a].s, end: words[b].e, text } : { id: `${a}-${b}` };
      let r;
      try { r = editDoc(doc, words, duration, quiet, { clean: !rnd(3), cut: [cut] }); } catch (e) { assert.match(e.message, /对不上|编号不对|text 是空的/); refused++; continue; }
      const had = new Set(doc.cutWords);
      const added = r.doc.cutWords.filter((i) => !had.has(i));
      const { maybe, content } = reviewCuts(shown, added, analyze(shown, duration, quiet));
      const listed = new Set([...maybe, ...content].flatMap((x) => Array.from({ length: x.b - x.a + 1 }, (_, k) => x.a + k)));
      const silent = added.filter((i) => !junk.has(i) && !listed.has(i));
      assert.deepEqual(silent, [], `种子 ${seed}：没请核对就删了 ${showCut(shown, silent)}`);
      if (cut.text) for (const i of added) if (!/^[嗯呃]/.test(shown[i].w)) assert.ok([shown, words].some((x) => plain(text).includes(plain(x[i].w))), `种子 ${seed}：要删「${text}」，却删了「${shown[i].w}」`);
      if (added.length) cuts++;
      doc = r.doc;
    }
  }
  assert.ok(cuts > 500 && refused > 500, `${cuts} / ${refused}`);
});
