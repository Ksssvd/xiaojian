// 22abd80 之后的复审和安全检查查出的问题。不联网，模型用替身，剪辑用真 ffmpeg
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-r6-test-'));
Object.assign(process.env, {
  CLIP_WORKSPACE: path.join(TMP, 'workspace'), CLIP_CONFIG: path.join(TMP, 'config.json'), EXPORT_DIR: path.join(TMP, 'out'),
  XIAOJIAN_LOCAL_TOKEN: 'r6-tok', XIAOJIAN_SHARE_PORT: '3999', DASHSCOPE_API_KEY: 'sk-r6-dummy', MODEL_ID: 'bailian:m',
});
const { session } = await import('../server/state.js');
const editor = await import('../server/editor.js');
const edits = await import('../server/edits.js');
const { loadDraft, saveDraft, wordsHash } = edits;
const { ffmpegPath, probe } = await import('../server/media.js');
const edl = await import('../web/edl.js');
const { compileEdl, docFromSegments, edlDuration, emptyDoc, gapRange, sameCut } = edl;
const index = await import('../server/index.js');

const exec = promisify(execFile);
const ff = (...a) => exec(ffmpegPath(), ['-y', '-v', 'error', ...a], { maxBuffer: 1 << 28 });
fs.mkdirSync(path.join(process.env.CLIP_WORKSPACE, 'edit'), { recursive: true });
const SRC = path.join(process.env.CLIP_WORKSPACE, 'edit', 'talk.mp4');
await ff('-f', 'lavfi', '-i', 'testsrc2=s=90x160:r=30:d=16', '-f', 'lavfi', '-i', 'sine=f=300:d=16', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', SRC);
const info = await probe(SRC);
const TWO = [{ w: '甲', s: 0, e: 1 }, { w: '乙', s: 8, e: 9 }];
const source = (over = {}) => ({ id: 's1', kind: 'source', origin: 'import', name: 's1.mp4', path: SRC, url: '/api/media/s1', status: 'ready', ...info, duration: 10, words: TWO, loud: { speech: [], blip: [] }, ...over });
const fresh = (over) => {
  Object.assign(session, { final: null, versions: [], versionIndex: -1, chat: [], guestChat: [], agentNotes: [], guest: false, busy: false });
  session.videos.clear();
  fs.rmSync(path.join(process.env.CLIP_WORKSPACE, 'edits'), { recursive: true, force: true });
  const v = source(over);
  session.videos.set('s1', v);
  session.srcCount = 9;
  return v;
};
const cut = (...ranges) => editor.cutSegments(ranges.map(([start, end, source_id = 's1']) => ({ source_id, start, end })));
const near = (a, b, tol = 0.05) => assert.ok(Math.abs(a - b) <= tol, `${a} 应约等于 ${b}`);
const mapIs = (v, want) => { assert.equal(v.map.length, want.length, JSON.stringify(v.map)); want.forEach(([a, b], i) => { near(v.map[i].start, a, 0.034); near(v.map[i].end, b, 0.034); }); };

const PORT = await index.startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${PORT}`;
const own = { 'x-xiaojian-local': 'r6-tok' };
const call = async (m, u, b, headers = own) => { const r = await fetch(base + u, { method: m, headers: { ...headers, 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); return { status: r.status, data: await r.json() }; };
const upload = async (files, headers = {}) => { const f = new FormData(); for (const [name, body] of files) f.append('files', new Blob([body]), name); const r = await fetch(`${base}/api/upload`, { method: 'POST', headers, body: f }); return { status: r.status, data: await r.json() }; };
after(async () => { await index.stopServer(); });

// ---------- 点名的边界 ----------
test('点名的片段边界照给：不多带、不丢短的、不闪出没点的画面', async () => {
  const s1 = fresh();
  const a = (await cut([0, 5], [8, 10])).video;
  mapIs(a, [[0, 5], [8, 10]]);
  mapIs((await editor.trimSource(s1, { pace: 'relaxed' })).video, [[0, 5], [8, 10]]);
  mapIs((await cut([2, 2.25])).video, [[2, 2.25]]);
  mapIs((await cut([0, 1], [3, 3.25])).video, [[0, 1], [3, 3.25]]);
  mapIs((await cut([0, 1.45])).video, [[0, 1.45]]);
});

test('点名只留前面一段后，加回后面一个词：只回来那个词和气口', async () => {
  const s1 = fresh();
  editor.commitVersion((await cut([0, 5])).video);
  const v = (await editor.trimSource(s1, { restore: [{ start: 8, end: 9, text: '乙' }] })).video;
  mapIs(v, [[0, 5], [7.9, 9.15]]);
});

test('停顿里疑似有人声：为了不误删整段留下时，要明说', async () => {
  fresh({ loud: { speech: [0], blip: [] } });
  const r = await cut([0, 1.45]);
  mapIs(r.video, [[0, 8]]);
  assert.match(r.warnings.join(), /有声音.*整段保留/);
});

test('平常剪停顿多留的一点气口不算点名的画面：首剪照给，切「紧凑」会缩短', async () => {
  const s1 = fresh();
  const v = (await cut([0, 1.25], [7.75, 9.3])).video;
  mapIs(v, [[0, 1.25], [7.75, 9.3]]);
  const { doc } = loadDraft(s1);
  assert.deepEqual([doc.keepSpans, doc.cutGaps], [[], [0, 1]]); // 文字稿上就是普通的已压停顿
  mapIs((await editor.trimSource(s1, { pace: 'tight' })).video, [[0, 1.05], [7.96, 9.05]]);
});

test('每个词单独点一段的长片：换算不卡住别的操作', () => {
  const words = Array.from({ length: 1200 }, (_, i) => ({ w: '甲', s: i, e: i + 0.25 }));
  const t = performance.now();
  docFromSegments(words, words.map((w) => ({ start: w.s, end: w.e })), 1200);
  assert.ok(performance.now() - t < 300, `${performance.now() - t} 毫秒`);
});

// ---------- 刚重新打开、文字稿还没取回来 ----------
test('文字稿还没取回来时退回上一版：稿子一起退，改字再出片还是那一版', async () => {
  const s1 = fresh();
  for (const end of [5, 3]) editor.commitVersion((await cut([0, end])).video);
  delete s1.words; s1.status = 'transcribing';
  editor.moveVersion(-1);
  Object.assign(s1, { words: TWO, status: 'ready' }); editor.fillSpans(s1);
  const d = loadDraft(s1);
  assert.equal(d.baseId, session.final.videoId);
  saveDraft(s1, { ...d.doc, fixes: { 0: '换' } }, { byUser: true });
  near((await editor.renderDraft(s1)).duration, 5);
});

test('带字幕的成片删到只剩点名的画面也能出片；把话加回来，字幕也回来', async () => {
  const s1 = fresh();
  editor.commitVersion((await cut([0, 5])).video);
  await editor.renderDraft(s1, { subtitle: true });
  const only = (await editor.trimSource(s1, { cut: [{ start: 0, end: 1 }] })).video;
  mapIs(only, [[1, 5]]);
  assert.equal((await call('GET', '/api/edits/s1')).data.subtitle, true);
  assert.ok((await editor.trimSource(s1, { restore: [{ start: 0, end: 1 }] })).video.recipe.subtitle);
});

test('文字稿还没取回来时再剪带字幕的成片：说明要等，不悄悄把字幕弄没；没人说话的素材不拦', async () => {
  const s1 = fresh();
  editor.commitVersion((await cut([0, 5])).video);
  const v = await editor.renderDraft(s1, { subtitle: true });
  delete s1.words; s1.status = 'transcribing';
  await assert.rejects(cut([0, 4, v.id]), /还在转写/);
  Object.assign(s1, { words: TWO, status: 'ready' });
  const again = (await cut([0, 4, v.id])).video;
  assert.ok(again.recipe.subtitle);
  mapIs(again, [[0, 4]]);
  fresh({ words: undefined });
  near((await cut([1, 2])).video.duration, 1);
});

// ---------- 随机连着操作 ----------
const rng = (seed) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
test('随机 3000 次：点名的画面一帧不少，没点的最多多出气口；换算两遍结果不变', () => {
  const r = rng(11);
  for (let k = 0; k < 3000; k++) {
    const words = []; let t = r() * 3;
    for (let i = 0, n = 1 + Math.floor(r() * 12); i < n; i++) { const e = t + 0.15 + r() * 0.5; words.push({ w: '字', s: +t.toFixed(3), e: +e.toFixed(3) }); t = e + (r() < 0.6 ? r() * 4 : 0); }
    const dur = +(t + r() * 2).toFixed(3);
    const segs = [];
    for (let x = r(); x < dur - 0.2;) { const end = Math.min(dur, x + 0.1 + r() * 3); segs.push({ start: +x.toFixed(3), end: +end.toFixed(3) }); x = end + 0.05 + r() * 2; }
    if (!segs.length) continue;
    const pace = ['tight', 'natural', 'relaxed'][k % 3];
    const doc = docFromSegments(words, segs, dur, { pace });
    const out = compileEdl(words, doc, dur);
    const over = (list, a, b) => list.reduce((n, s) => n + Math.max(0, Math.min(s.end, b) - Math.max(s.start, a)), 0);
    const why = () => JSON.stringify({ k, words, segs, dur, doc, out });
    for (let i = -1; i < words.length; i++) {
      const g = gapRange(words, i, dur);
      for (const s of segs) {
        const [a, b] = [Math.max(s.start, g.start), Math.min(s.end, g.end)];
        if (b - a > 0.5 || (s.start >= g.start && s.end <= g.end)) assert.ok(over(out, a, b) > b - a - 0.004, why());
      }
      const extra = over(out, g.start, g.end) - over(segs, g.start, g.end);
      assert.ok(extra <= 0.28 + 0.17 + 0.07, why());
    }
    if (!out.length) continue;
    const twice = compileEdl(words, docFromSegments(words, out, dur, doc), dur);
    const same = out.reduce((n, s) => n + over(twice, s.start, s.end), 0); // 不到两帧的缝会并上
    assert.ok(edlDuration(out) - same < 0.01 && edlDuration(twice) - same < 0.07 * (words.length + 1) && twice.every((s) => over(out, s.start, s.end) > s.end - s.start - 0.07 * words.length), `${why()} ${JSON.stringify(twice)}`);
  }
});

// 每个词一个不同的字，字幕里有哪些字就知道留了哪些词
const TALK = [['甲', 1, 1.5], ['乙', 1.6, 2.1], ['丙', 5, 5.5], ['丁', 5.55, 6], ['戊', 6.4, 6.9], ['己', 10, 10.6], ['庚', 10.7, 11.2], ['辛', 14, 14.6]].map(([w, s, e]) => ({ w, s, e }));
for (const seed of [3, 71, 905, 4242]) {
  test(`随机连着做（第 ${seed} 组）：首剪、改稿、换字幕、微调、再剪、退版本后，时长、画面、字幕、文字稿都对得上`, async () => {
    const s1 = fresh({ words: TALK, duration: 16 });
    const r = rng(seed);
    const pick = (list) => list[Math.floor(r() * list.length)];
    const seen = new Map(); // 每一版定稿时的样子
    const log = [];
    let named = []; // 现在应该留着的点名画面
    let banned = []; // 点名剪掉的停顿画面：除非用户自己恢复，否则不能回来（两头 0.3 秒可能是气口，不算）
    const ban = (segs, skip = []) => { for (let i = -1; i < TALK.length; i++) { const g = gapRange(TALK, i, 16); if (skip.includes(i)) continue;
      const cuts = segs.map((s) => ({ start: Math.max(s.start, g.start), end: Math.min(s.end, g.end) })).filter((s) => s.end > s.start).sort((x, y) => x.start - y.start);
      let at = g.start + 0.3; for (const c of [...cuts, { start: g.end - 0.3, end: g.end }]) { const end = Math.min(c.start, g.end - 0.3); if (end - at > 0.1) banned.push({ start: at, end }); at = Math.max(at, c.end); } } };
    const unban = (a, b) => { banned = banned.filter((s) => s.end <= a || s.start >= b); };
    const gapsOf = (d) => Array.from({ length: TALK.length + 1 }, (_, i) => i - 1).filter((i) => gapRange(TALK, i, 16).end - gapRange(TALK, i, 16).start > 0.35);
    const drop = (a, b) => { named = named.flatMap((s) => (s.end <= a || s.start >= b ? [s] : [{ start: s.start, end: Math.min(s.end, a) }, { start: Math.max(s.start, b), end: s.end }].filter((x) => x.end - x.start > 0.001))); };
    const verify = () => {
      const v = session.videos.get(session.final.videoId);
      const { doc, baseId } = loadDraft(s1);
      const why = `${log.join(' → ')}\n${JSON.stringify({ map: v.map, doc, named })}`;
      const plan = compileEdl(TALK, doc, 16);
      assert.equal(baseId, v.id, why);
      assert.ok(sameCut(doc, v.edit.doc), why);
      assert.ok(plan.length === v.map.length && plan.every((s, i) => Math.abs(s.start - v.map[i].start) < 0.034 && Math.abs(s.end - v.map[i].end) < 0.034), why);
      assert.ok(Math.abs(v.duration - edlDuration(plan)) < 0.034 * (plan.length + 1), `${v.duration} / ${edlDuration(plan)} ${why}`);
      for (const n of named) assert.ok(v.map.some((m) => m.start < n.start + 0.034 && m.end > n.end - 0.034), `少了点名的画面 ${JSON.stringify(n)} ${why}`);
      for (const n of banned) assert.ok(v.map.every((m) => Math.min(m.end, n.end) - Math.max(m.start, n.start) < 0.07), `点名剪掉的画面回来了 ${JSON.stringify(n)} ${why}`);
      assert.ok(Math.abs(v.duration - edl.fileDuration(plan, 30)) < 0.034, `页面显示 ${edl.fileDuration(plan, 30)}，实际 ${v.duration} ${why}`);
      const text = TALK.filter((_, i) => !doc.cutWords.includes(i)).map((w) => doc.fixes[TALK.indexOf(w)] ?? w.w).join('');
      let srt = ''; try { srt = editor.finalSrt().replace(/[^一-鿿]/g, ''); } catch (e) { assert.equal(e.code, 'no_subtitle', why); }
      assert.equal(srt, text, why);
      const known = seen.get(v.id);
      if (known) assert.deepEqual(v.map, known.map, why); else seen.set(v.id, { map: structuredClone(v.map), named, banned });
    };
    const edit = (fn) => { const { doc } = loadDraft(s1); const next = fn(doc); if (compileEdl(TALK, next, 16).length) { saveDraft(s1, next, { byUser: true }); return true; } return false; };
    const first = async () => {
      // 一段连着说话的 + 停顿中间单独点一段展示画面
      const g = pick([[2.1, 5], [6.9, 10], [11.2, 14]]);
      const a = +(g[0] + 0.3 + r()).toFixed(2); const b = +(a + 0.1 + r() * 1.2).toFixed(2);
      const talk = [[0.9, 2.2], [4.9, 7.1], [9.95, 11.3], [13.9, 14.7]].filter(() => r() < 0.6);
      log.push(`按时间剪 ${JSON.stringify([...talk, [a, b]])}`);
      const v = (await cut(...[...talk, [a, b]].sort((x, y) => x[0] - y[0]))).video;
      named = [{ start: a, end: b }]; banned = []; ban([...talk, [a, b]].map(([start, end]) => ({ start, end })));
      editor.commitVersion(v);
    };
    await first(); verify();
    const ops = {
      async first() { await first(); },
      async words() {
        const a = Math.floor(r() * TALK.length); const b = Math.min(TALK.length - 1, a + Math.floor(r() * 3)); const on = r() < 0.5;
        if (!edit((d) => edl.cutWordRange(d, TALK, 16, a, b, on))) return;
        log.push(`${on ? '删' : '恢复'}词 ${a}-${b}`); if (b > a) drop(TALK[a].e, TALK[b].s); if (b > a && !on) unban(TALK[a].e, TALK[b].s);
        await editor.renderDraft(s1);
      },
      async pause() {
        const i = pick(gapsOf()); const g = gapRange(TALK, i, 16); const on = r() < 0.5;
        if (!edit((d) => edl.cutPause(d, TALK, 16, i, on))) return;
        log.push(`${on ? '压' : '恢复'}停顿 ${i}`); drop(g.start, g.end); if (!on) unban(g.start, g.end);
        await editor.renderDraft(s1);
      },
      async fix() { const i = Math.floor(r() * TALK.length); log.push(`改字 ${i}`); edit((d) => ({ ...d, fixes: { ...d.fixes, [i]: pick(['改', '换', '新']) } })); await editor.renderDraft(s1); },
      async subtitle() { const on = r() < 0.6; const st = pick(['classic', 'bold', 'pop']); log.push(`字幕 ${on ? st : '关'}`); await editor.renderDraft(s1, { subtitle: on, subtitleStyle: st }); },
      async pace() { const p = pick(['tight', 'natural', 'relaxed']); log.push(`气口 ${p}`); editor.commitVersion((await editor.trimSource(s1, { pace: p, maxPause: r() < 0.5 ? 0.6 : undefined })).video); },
      async loosen() { log.push('放宽停顿'); editor.commitVersion((await editor.trimSource(s1, { maxPause: 20 })).video); },
      async trim() {
        const i = Math.floor(r() * TALK.length); const w = TALK[i]; const on = r() < 0.5; const { doc } = loadDraft(s1);
        if (on && !compileEdl(TALK, { ...doc, cutWords: [...doc.cutWords, i] }, 16).length) return;
        log.push(`微调${on ? '删' : '加回'} ${w.w}`);
        editor.commitVersion((await editor.trimSource(s1, { [on ? 'cut' : 'restore']: [{ start: w.s, end: w.e }] })).video);
      },
      async color() { log.push('调色'); editor.commitVersion((await editor.applyColor(session.videos.get(session.final.videoId), { preset: 'bw_film' })).video); },
      async recut() {
        const cur = session.videos.get(session.final.videoId); if (cur.duration < 1.5) return;
        const a = +(r() * cur.duration * 0.3).toFixed(2); const b = +(cur.duration * (0.7 + r() * 0.3)).toFixed(2);
        const src = editor.composeClipMap([{ source_id: cur.id, start: a, end: b }], (id) => session.videos.get(id));
        const left = named.flatMap((n) => src.map((m) => ({ start: Math.max(n.start, m.start), end: Math.min(n.end, m.end) })).filter((x) => x.end - x.start > 0.034));
        log.push(`再剪 ${a}-${b}`);
        const v = await cut([a, b, cur.id]).catch((e) => { assert.equal(e.code, 'empty_edit'); }); if (!v) return;
        named = left; ban(src, cur.edit.doc.cutGaps); editor.commitVersion(v.video);
      },
      async version() {
        const step = r() < 0.6 ? -1 : 1; if (!session.versions[session.versionIndex + step]) return;
        log.push(step < 0 ? '上一版' : '下一版');
        const gone = r() < 0.5; // 一半时候像刚重新打开那样，文字稿还没回来
        if (gone) { delete s1.words; s1.status = 'transcribing'; }
        editor.moveVersion(step);
        if (gone) { Object.assign(s1, { words: TALK, status: 'ready' }); editor.fillSpans(s1); }
        ({ named, banned } = seen.get(session.final.videoId));
      },
    };
    for (let k = 0; k < 22; k++) { await ops[pick(Object.keys(ops))](); verify(); }
  });
}

test('点名剪掉的停顿：之后放宽停顿不放回来；真正自动压的照样放回来', async () => {
  const s1 = fresh({ words: [{ w: '甲', s: 0, e: 1 }, { w: '乙', s: 2, e: 3 }, { w: '丙', s: 6, e: 7 }] });
  for (const first of [[[0, 1.6], [2, 10]], [[0, 1.1], [2, 10]], [[0, 1.4], [1.9, 10]]]) {
    editor.commitVersion((await cut(...first)).video);
    const was = session.videos.get(session.final.videoId);
    assert.equal(was.map.length, 2);
    mapIs((await editor.trimSource(s1, { maxPause: 1.1 })).video, [[0, was.map[0].end], [was.map[1].start, 3.15], [5.9, 7.15]]);
    mapIs((await editor.trimSource(s1, { maxPause: 9 })).video, was.map.map((m) => [m.start, m.end]));
  }
  // 旧成片的记录里把它算成了自动压的，也不放回来
  const old = session.videos.get(session.final.videoId);
  old.edit.auto_gaps = [0];
  mapIs((await editor.trimSource(s1, { maxPause: 9 })).video, old.map.map((m) => [m.start, m.end]));
});

test('点名留的画面整段不要了：两边的话之间恢复平常的气口', async () => {
  const s1 = fresh();
  editor.commitVersion((await cut([0, 1], [3, 5], [8, 9])).video);
  mapIs((await editor.trimSource(s1, { cut: [{ start: 3, end: 5 }] })).video, [[0, 1.15], [7.9, 9]].map(([a, b], i) => (i ? [a, session.videos.get(session.final.videoId).map.at(-1).end] : [a, b])));
});

test('气口留得比要求的最长停顿还长：再压时要压短', async () => {
  const s1 = fresh();
  editor.commitVersion((await cut([0, 1.35], [7.65, 9.1])).video);
  mapIs((await editor.trimSource(s1, { maxPause: 0.8 })).video, [[0, 1.35], [7.65, 9.15]]);
  mapIs((await editor.trimSource(s1, { maxPause: 0.5 })).video, [[0, 1.15], [7.9, 9.15]]);
});

test('文字稿显示的时长和实际文件一致：刀数多也不差', async () => {
  const words = Array.from({ length: 20 }, (_, i) => ({ w: '字', s: +(i * 0.5 + 0.011).toFixed(3), e: +(i * 0.5 + 0.212).toFixed(3) }));
  const s1 = fresh({ words });
  const v = (await editor.trimSource(s1, { maxPause: 0.2, pace: 'tight' })).video;
  assert.ok(v.map.length > 10);
  const { data: d } = await call('GET', '/api/edits/s1');
  near(edl.fileDuration(compileEdl(d.words, d.doc, d.duration), d.fps), v.duration, 0.034);
});

// ---------- 没确认存好的修改 ----------
test('退回上一版、重剪：待找回稿里独有的改字不丢，重新打开也还在', async () => {
  const s1 = fresh();
  for (const end of [2, 10]) editor.commitVersion((await cut([0, end])).video);
  const mine = { ...loadDraft(s1).doc, cutWords: [1] };
  saveDraft(s1, mine, { byUser: true });
  session.busy = true;
  edits.keepUnsaved(s1, { ...mine, fixes: { 0: '更正' } }, { rev: 0, busy: true });
  session.busy = false;
  editor.moveVersion(-1);
  const has = () => loadDraft(session.videos.get('s1')).stash.filter((d) => d.fixes[0] === '更正').length;
  assert.equal(has(), 1);
  editor.moveVersion(1); editor.commitVersion((await cut([0, 3])).video);
  assert.equal(has(), 1);
});

test('关页面时补交的修改：先到后到都不丢；和别处撞上、正在干活时放进可找回；停止这一轮也不撤掉', async () => {
  const s1 = fresh();
  const put = (b) => call('PUT', '/api/edits/s1', b);
  const { data: d } = await call('GET', '/api/edits/s1');
  const one = { ...d.doc, fixes: { 0: '一' } };
  const two = { ...d.doc, fixes: { 0: '一', 1: '二' } };
  const late = { rev: d.rev, doc: two, prev: one, words_hash: d.words_hash, keep: true };
  // 后发的先到
  assert.equal((await put(late)).status, 200);
  await put({ rev: d.rev, doc: one });
  assert.deepEqual(loadDraft(s1).doc.fixes, two.fixes);
  // 按顺序到，但后一份发出时还不知道前一份存成了
  fresh(); const v = loadDraft(s1).rev;
  await put({ rev: v, doc: one }); await put({ ...late, rev: v });
  assert.deepEqual([loadDraft(s1).doc.fixes, loadDraft(s1).stash], [two.fixes, []]);
  // 文字稿换过、对不上了：明说没收下，页面才不会把备份删掉
  const other = await put({ ...late, words_hash: 'x' });
  assert.deepEqual([other.status, other.data.error.code], [409, 'words_changed']);
  // 别处已经改过
  saveDraft(s1, { ...emptyDoc(), cutWords: [1] });
  const hit = await put({ ...late, prev: undefined, doc: { ...emptyDoc(), fixes: { 0: '三' } } });
  assert.equal(hit.data.stash.unsaved, true);
  assert.deepEqual([loadDraft(s1).doc.cutWords, loadDraft(s1).stash.at(-1).fixes], [[1], { 0: '三' }]);
  // 正在干活时收下，之后点停止
  const before = editor.markTurn(); session.busy = true;
  saveDraft(s1, { ...emptyDoc(), cutWords: [0] });
  assert.equal((await put({ ...late, doc: { ...emptyDoc(), fixes: { 1: '四' } } })).status, 200);
  session.busy = false; editor.undoTurn(before);
  assert.deepEqual([loadDraft(s1).doc.cutWords, loadDraft(s1).stash.map((x) => x.fixes)], [[1], [{ 0: '三' }, { 1: '四' }]]);
});

// ---------- 安全 ----------
test('伪装成视频的播放清单、拼接列表：上传和导入都拒绝，文件不留；常见格式照常导入', async () => {
  fresh();
  const secret = path.join(TMP, 'talk.ts');
  await ff('-i', SRC, '-t', '2', '-c', 'copy', secret);
  const hls = (f) => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${f}\n#EXT-X-ENDLIST\n`;
  const fakes = { 'a.mp4': hls(secret), 'b.mp4': hls(`../../${path.basename(secret)}`), 'c.mp4': `ffconcat version 1.0\nfile '${SRC}'\n` };
  const uploads = path.join(process.env.CLIP_WORKSPACE, 'uploads');
  for (const [name, text] of Object.entries(fakes)) {
    const r = await upload([[name, text]]);
    assert.equal(r.status, 400, name);
    const f = path.join(TMP, name); fs.writeFileSync(f, text);
    delete process.env.XIAOJIAN_SHARE_PORT; // 日常才能从本机导入
    assert.equal((await index.importPaths([f])).videos.length, 0, name);
    process.env.XIAOJIAN_SHARE_PORT = '3999';
    await assert.rejects(probe(f), undefined, name);
  }
  // 能跟着清单读到文件的那几种写法，换成不设名单的 ffprobe 确实读得出来（说明测试真的在测这件事）
  const { ffprobePath } = await import('../server/media.js');
  await exec(ffprobePath(), ['-v', 'error', '-show_streams', path.join(TMP, 'a.mp4')]).then((r) => assert.match(r.stdout, /codec_type=video/), () => {});
  assert.equal(fs.readdirSync(uploads).length, 0);
  const av = ['-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=10:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-shortest'];
  const kinds = { mp4: av, mov: av, m4v: av, mkv: av, avi: [...av, '-c:v', 'mpeg4'], webm: [...av, '-c:v', 'libvpx', '-c:a', 'libopus'], mp3: ['-i', SRC, '-vn', '-t', '1'], wav: ['-i', SRC, '-vn', '-t', '1'], m4a: ['-i', SRC, '-vn', '-t', '1'], aac: ['-i', SRC, '-vn', '-t', '1'], flac: ['-i', SRC, '-vn', '-t', '1'], png: ['-i', SRC, '-frames:v', '1'], jpg: ['-i', SRC, '-frames:v', '1'], webp: ['-i', SRC, '-frames:v', '1'], gif: ['-i', SRC, '-t', '0.5'] };
  await Promise.all(Object.entries(kinds).map(async ([ext, args]) => { const f = path.join(TMP, `ok.${ext}`); await ff(...args, f); const i = await probe(f); assert.ok(i.width || i.hasAudio, ext); }));
});

/** 自己指定 Host 头 */
const raw = (u, headers) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: PORT, path: u, headers }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
test('外来域名打不开成片和素材文件，本机地址照常', async (t) => {
  fresh();
  delete process.env.XIAOJIAN_SHARE_PORT;
  t.after(() => { process.env.XIAOJIAN_SHARE_PORT = '3999'; });
  editor.commitVersion((await cut([0, 2])).video);
  for (const u of ['/files/edit/final.mp4', session.videos.get(session.final.videoId).url, '/api/state']) {
    assert.equal(await raw(u, { host: 'evil.example', ...own }), 403, u);
    assert.equal(await raw(u, { host: `localhost:${PORT}`, ...own }), 200, u);
  }
  const f = path.join(process.env.CLIP_WORKSPACE, 'uploads', 'x.mp4'); fs.writeFileSync(f, 'x');
  assert.equal(await raw('/files/uploads/x.mp4', { host: 'evil.example' }), 403);
  fs.rmSync(f);
  assert.ok(!fs.existsSync(path.join(ROOT, 'share.sh')));
});

test('没有通行证时不能开分享模式', async () => {
  const env = { ...process.env, XIAOJIAN_SHARE_PORT: '3999', CLIP_WORKSPACE: path.join(TMP, 'ws-share') }; delete env.XIAOJIAN_LOCAL_TOKEN;
  const code = `const m = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/index.js')).href)}); await m.startServer({ port: 0 }).then(() => console.log('开了'), (e) => console.log(e.message)); process.exit()`;
  assert.match((await exec(process.execPath, ['--input-type=module', '-e', code], { env })).stdout, /不能用来分享/);
});

test('访客上传有单个大小、总量、剩余空间三道限制；主人不受影响', async () => {
  fresh();
  assert.ok(index.GUEST_UPLOAD, '访客上传没有上限');
  const old = { ...index.GUEST_UPLOAD };
  const small = path.join(TMP, 'guest.mp4');
  await ff('-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=10:d=1', small);
  const clip = fs.readFileSync(small);
  const uploads = path.join(process.env.CLIP_WORKSPACE, 'uploads');
  try {
    Object.assign(index.GUEST_UPLOAD, { file: clip.length - 1, total: clip.length * 10, spare: 0 });
    const big = await upload([['a.mp4', clip]]);
    assert.deepEqual([big.status, big.data.error.code], [413, 'file_too_large']);
    Object.assign(index.GUEST_UPLOAD, { file: clip.length + 1, total: Math.round(clip.length * 2.5) });
    assert.equal((await upload([['a.mp4', clip]])).status, 200);
    const both = await Promise.all([upload([['b.mp4', clip]]), upload([['c.mp4', clip]])]); // 同时传也不能超
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 413]);
    Object.assign(index.GUEST_UPLOAD, { total: clip.length * 100, spare: Number.MAX_SAFE_INTEGER });
    assert.equal((await upload([['d.mp4', clip]])).status, 507);
    Object.assign(index.GUEST_UPLOAD, { file: 1, total: 1 });
    assert.equal((await upload([['e.mp4', clip]], own)).status, 200);
    assert.equal(fs.readdirSync(uploads).filter((f) => !f.endsWith('.json')).length, 3);
  } finally { Object.assign(index.GUEST_UPLOAD, old); }
});

test('Mac 应用不读当前文件夹的 .env；直接运行网页版照常读', async () => {
  const dir = path.join(TMP, 'cwd'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.env'), `ARK_API_KEY=from-dotenv\nPORT=0\nCLIP_WORKSPACE=${path.join(TMP, 'ws-env')}\n`);
  const env = { ...process.env }; for (const k of ['ARK_API_KEY', 'PORT', 'CLIP_WORKSPACE', 'XIAOJIAN_LOCAL_TOKEN', 'XIAOJIAN_SHARE_PORT']) delete env[k];
  const code = `process.env.CLIP_WORKSPACE = ${JSON.stringify(path.join(TMP, 'ws-app'))}; await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/index.js')).href)}); console.log('KEY=' + process.env.ARK_API_KEY); process.exit()`;
  assert.match((await exec(process.execPath, ['--input-type=module', '-e', code], { cwd: dir, env })).stdout, /KEY=undefined/);
  const web = execFile(process.execPath, [path.join(ROOT, 'server/index.js')], { cwd: dir, env });
  await new Promise((resolve, reject) => { web.stdout.on('data', (x) => /已启动/.test(x) && resolve()); web.on('exit', () => reject(new Error('没启动'))); });
  web.removeAllListeners('exit'); web.kill();
  assert.ok(fs.existsSync(path.join(TMP, 'ws-env', 'uploads')));
});

test('访客上传夹带大量文字：直接拒绝，不攒在内存里；主人和网页照常上传', async () => {
  fresh();
  const f = new FormData(); f.append('x', 'a'.repeat(1000)); f.append('files', new Blob(['x']), 'a.mp4');
  const r = await fetch(`${base}/api/upload`, { method: 'POST', body: f });
  assert.deepEqual([r.status, (await r.json()).error.code], [400, 'upload_failed']);
});

test('访客占着上传名额不发内容：到时断开，额度还回来', async () => {
  fresh();
  const old = { ...index.GUEST_UPLOAD };
  Object.assign(index.GUEST_UPLOAD, { idle: 300, spare: 0 });
  try {
    const req = http.request(`${base}/api/upload`, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': index.GUEST_UPLOAD.total - 10 } });
    const gone = new Promise((r) => { req.on('error', r); req.on('response', r); });
    req.write('--x\r\n');
    await new Promise((r) => { setTimeout(r, 100); });
    assert.equal((await upload([['a.mp4', 'x'.repeat(100)]])).status, 413);
    await Promise.race([gone, new Promise((r, no) => { setTimeout(() => { req.destroy(); no(new Error('一直占着')); }, 3000); })]);
    await new Promise((r) => { setTimeout(r, 50); });
    assert.equal((await upload([['a.mp4', 'x'.repeat(100)]])).data.error.code, 'invalid_media');
  } finally { Object.assign(index.GUEST_UPLOAD, old); }
});

test('主人的硬盘剩余空间不够时，访客不能再让小剪干活；主人不受影响', async () => {
  const s1 = fresh({ origin: 'upload' });
  const old = { ...index.GUEST_UPLOAD };
  Object.assign(index.GUEST_UPLOAD, { spare: Number.MAX_SAFE_INTEGER });
  try {
    const rev = loadDraft(s1).rev;
    assert.equal((await call('POST', '/api/edits/s1/render', { rev }, {})).status, 507);
    assert.equal((await call('POST', '/api/chat', { message: '剪一下' }, {})).status, 507);
    assert.equal(session.busy, false);
    assert.equal((await call('POST', '/api/edits/s1/render', { rev })).status, 200);
    for (let i = 0; session.busy && i < 200; i++) await new Promise((r) => { setTimeout(r, 50); });
    assert.equal(session.versions.length, 1);
  } finally { Object.assign(index.GUEST_UPLOAD, old); }
});
