// 0.4.0 网感口播：动画卡片的位置、内容校验、叠加，字幕样式和重点词。渲染器和模型用替身，合成用真 ffmpeg
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-vis-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');
process.env.DASHSCOPE_API_KEY = 'sk-vis-dummy';
process.env.MODEL_ID = 'bailian:m';

const { session } = await import('../server/state.js');
const editor = await import('../server/editor.js');
const inserts = await import('../server/inserts.js');
const { createClipTools } = await import('../server/tools.js');
const { setFrameRenderer } = await import('../server/explainer/render.js');
const { loadDraft, saveDraft } = await import('../server/edits.js');
const { ffmpegPath, probe } = await import('../server/media.js');
const { subtitleStyle, buildCaptions, checkKeywords, renderSubs } = await import('../server/subs.js');
const { SUBTITLE_STYLES } = await import('../web/subtitleStyles.js');
const { emptyDoc } = await import('../web/edl.js');

const ff = (...a) => execFileSync(ffmpegPath(), ['-y', '-v', 'error', ...a], { maxBuffer: 1 << 28 });
const tools = Object.fromEntries(createClipTools().map((t) => [t.name, t]));

const SRC = path.join(TMP, 'talk.mp4');
ff('-f', 'lavfi', '-i', 'color=c=0x2040c0:s=270x480:r=30:d=30', '-f', 'lavfi', '-i', 'sine=f=300:d=30', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', SRC);
const LINES = ['大家好。', '我用AI剪视频。', '效率提升了35%。', '第一步先导入。', '第二步说需求。', '第三步等成片。', '真的很省时间。', '关注我吧。'];
const words = LINES.flatMap((t, k) => { const c = t.match(/[A-Za-z0-9%]+。?|./gu).reduce((a, x) => (x === '。' ? [...a.slice(0, -1), a.at(-1) + x] : [...a, x]), []); return c.map((w, i) => ({ w, s: k * 3.5 + i * 0.3, e: k * 3.5 + i * 0.3 + 0.28 })); });
const s1 = { id: 's1', kind: 'source', origin: 'import', name: 'talk.mp4', path: SRC, url: '/api/media/s1', status: 'ready', ...(await probe(SRC)), words, loud: { speech: [], blip: [] } };
session.videos.set('s1', s1);
session.srcCount = 1;

const drawn = [];
let layoutIssue = () => [];
setFrameRenderer({
  inspect: async ({ composition, times }) => times.map((time) => ({ time, issues: layoutIssue(composition) })),
  renderClips: async ({ composition, clips }) => {
    for (const c of clips) {
      const s = composition.shots[c.shot];
      drawn.push(s.template);
      ff('-f', 'lavfi', '-i', `color=c=red:s=${composition.width}x${composition.height}:r=30:d=${s.end - s.start}`, '-pix_fmt', 'yuv420p', c.outPath);
    }
    return { frames: 1 };
  },
});
let plan = null;
const asks = [];
globalThis.fetch = async (_u, o) => {
  asks.push(JSON.parse(o.body));
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) } }], usage: {} }), { status: 200 });
};
const at = (list, name) => inserts.sentencesOf(inserts.spokenWords(session.videos.get(name))).findIndex((s) => s.text.includes(list)) + 1;
/** 某一刻某个位置的颜色 */
const pixel = (file, t, x, y) => [...ff('-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `crop=2:2:${x}:${y},scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-')];
const isRed = ([r, g, b]) => r > 180 && g < 90 && b < 90;
const isBlue = ([r, g, b]) => b > 140 && r < 90;

let v1;
test('add_visuals：卡片落在对应那句话上，说话人变小窗，声音和时长不变；编造的数字、不合格的卡片不用', async () => {
  plan = { theme: 'night', keywords: ['省时间', '没说过的词'], cards: [
    { from: at('35%', 's1'), to: at('35%', 's1'), template: 'big_number', params: { value: '35%', label: '效率提升' }, layout: 'full' },
    { from: at('第一步', 's1'), to: at('第三步', 's1'), template: 'steps', params: { heading: '三步出片', steps: ['导入', '说需求', '等成片'] }, layout: 'pip' },
    { from: at('省时间', 's1'), to: at('省时间', 's1'), template: 'big_number', params: { value: '90%', label: '编的' }, layout: 'pip' },
  ] };
  const r = await tools.add_visuals.exec({ video_id: 's1' }, {});
  assert.deepEqual(r.cards.map((c) => [c.template, c.layout]), [['big_number', 'full'], ['steps', 'pip']]);
  assert.deepEqual(r.keywords, ['省时间']);
  assert.ok(r.notes.some((n) => n.includes('90%')));
  v1 = session.videos.get(r.video_id);
  assert.ok(Math.abs(v1.duration - s1.duration) < 0.1);
  assert.equal(v1.hasAudio, true);
  const [big, steps] = v1.cards;
  assert.ok(Math.abs(big.start - 6.9) < 0.05, `大数字开始于 ${big.start}`);
  assert.ok(steps.start >= 10.3 && steps.end <= 20);
  assert.ok(isBlue(pixel(v1.path, 1, 135, 240)), '没有卡片时是原画面');
  assert.ok(isRed(pixel(v1.path, big.start + 1, 135, 330)), '整屏卡片没有小窗');
  assert.ok(isRed(pixel(v1.path, steps.start + 2, 135, 100)));
  assert.ok(isBlue(pixel(v1.path, steps.start + 2, 135, 335)), '小窗里是说话人');
  assert.ok(isBlue(pixel(v1.path, steps.end + 0.5, 135, 100)), '卡片结束回到原画面');
  assert.ok(!asks.at(-1).messages[1].content.includes('image_focus「'), '没有图片时不提供图片模板');
});

test('改剪辑、调色、换字幕之后卡片都跟着那句话走；没变的卡片不重画', async () => {
  const n = drawn.length;
  const doc = { ...emptyDoc(), cutWords: words.flatMap((w, i) => (w.s < 6.9 ? [i] : [])) }; // 删掉前两句
  saveDraft(s1, doc, { baseId: v1.id });
  const v2 = await editor.renderDraft(s1, { subtitle: true, subtitleStyle: 'pop' });
  assert.ok(v2.recipe.inserts && v2.recipe.subtitle.preset === 'pop');
  assert.equal(v2.cards.length, 2, '加了字幕以后也要知道卡片在哪，不能误报"没显示"');
  const layer = session.videos.get(v2.from);
  assert.equal(layer.cards.length, 2);
  assert.ok(layer.cards[0].start < 0.3, '前面剪掉后卡片跟着提前');
  assert.equal(drawn.length, n, '时长没变的卡片直接用上次画好的');
  const graded = (await editor.applyColor(v2, { preset: 'bw_film' })).video;
  assert.deepEqual(Object.keys(graded.recipe).sort(), ['color', 'inserts', 'subtitle']);
  const cards = session.videos.get(graded.from);
  assert.ok(isRed(pixel(cards.path, cards.cards[0].start + 1, 135, 100)), '调色只调说话画面，不动卡片颜色');
});

test('对应的话剪掉了：那张不显示并说明原因；把话加回来，卡片也回来', async () => {
  const base = session.videos.get(loadDraft(s1).baseId);
  const cutAll = words.flatMap((w, i) => (w.s < 6.9 || (w.s > 10 && w.s < 20) ? [i] : []));
  saveDraft(s1, { ...emptyDoc(), cutWords: cutAll });
  const v = await editor.renderDraft(s1, {});
  const layer = v.recipe.subtitle ? session.videos.get(v.from) : v;
  assert.equal(layer.cards.length, 1);
  assert.equal(layer.cards_skipped[0].reason, '对应的那句话已经剪掉了');
  saveDraft(s1, { ...emptyDoc(), cutWords: words.flatMap((w, i) => (w.s > 6 && w.s < 20 ? [i] : [])) }); // 两张对应的话全剪掉
  const none = await editor.renderDraft(s1, {});
  assert.equal(none.recipe.inserts, undefined);
  saveDraft(s1, emptyDoc());
  const back = await editor.renderDraft(s1, {});
  assert.equal(back.recipe.inserts.items.length, 2);
  assert.ok(base);
});

test('edit_visual：改一张只重画那一张；能加、能删、能全拿掉；找不到原文要报错', async () => {
  const cur = () => session.final.videoId;
  let n = drawn.length;
  const changed = await tools.edit_visual.exec({ video_id: cur(), action: 'change', index: 1, params: { label: '效率大涨' } }, {});
  assert.equal(drawn.length, n + 1);
  assert.equal(changed.cards.length, 2);
  const added = await tools.edit_visual.exec({ video_id: changed.video_id, action: 'add', text: '真的很省时间', template: 'keyword', params: { word: '省时间', explain: '真的省' } }, {});
  assert.deepEqual(added.cards.map((c) => c.template), ['big_number', 'steps', 'keyword']);
  await assert.rejects(() => tools.edit_visual.exec({ video_id: added.video_id, action: 'add', text: '根本没说过的话', template: 'keyword' }, {}), /找不到/);
  await assert.rejects(() => tools.edit_visual.exec({ video_id: added.video_id, action: 'change', index: 2, template: 'compare', params: { heading: 1 } }, {}), /内容格式[\s\S]*compare/, '填错时要告诉模型正确格式');
  await assert.rejects(() => tools.edit_visual.exec({ video_id: added.video_id, action: 'change', index: 9 }, {}), /没有第 9 张/);
  const less = await tools.edit_visual.exec({ video_id: added.video_id, action: 'remove', index: 2 }, {});
  assert.deepEqual(less.cards.map((c) => c.template), ['big_number', 'keyword']);
  const none = await tools.edit_visual.exec({ video_id: less.video_id, action: 'remove', all: true }, {});
  assert.deepEqual(none.cards, []);
  assert.ok(session.videos.get(none.video_id).recipe.subtitle, '字幕还在');
});

test('排版放不下：小窗换整屏，整屏也放不下就不用', async () => {
  const card = { id: 'c', ...inserts.anchorOf({ source_id: 's1', i: 0 }, { source_id: 's1', i: 3 }), template: 'keyword', params: { word: '好', explain: '好' }, layout: 'pip' };
  layoutIssue = (c) => (c.box.bottom < 0.7 ? [{ kind: 'out_of_box', text: 'x' }] : []);
  assert.equal((await inserts.fitCards(s1, [card], 'clean')).ok[0].layout, 'full');
  layoutIssue = () => [{ kind: 'out_of_box', text: 'x' }];
  assert.equal((await inserts.fitCards(s1, [card], 'clean')).dropped.length, 1);
  layoutIssue = () => [];
});

test('卡片位置（300 轮随机）：不重叠、不出片尾、每张至少停够看清的时间', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < 300; k++) {
    const items = Array.from({ length: 1 + Math.floor(rnd() * 8) }, (_, i) => { const a = Math.floor(rnd() * words.length); return { id: String(i), ...inserts.anchorOf({ source_id: 's1', i: a }, { source_id: 's1', i: Math.min(words.length - 1, a + Math.floor(rnd() * 12)) }) }; });
    const { placed, skipped } = inserts.placeInserts(s1, items);
    assert.equal(placed.length + skipped.length, items.length);
    placed.forEach((c, i) => {
      assert.ok(c.end <= s1.duration + 0.001 && c.start >= 0);
      assert.ok(c.end - c.start >= 1.19, `只停了 ${c.end - c.start}`);
      if (i) assert.ok(c.start >= placed[i - 1].end - 0.002);
    });
  }
});

test('字幕样式：四套都不超宽；重点词只认口播里有的；没给重点词时自动高亮数字和英文；老参数照旧有效', async () => {
  const list = words.map((w) => ({ ...w }));
  for (const [w, h] of [[1080, 1920], [1920, 1080], [720, 720]]) {
    for (const preset of Object.keys(SUBTITLE_STYLES)) {
      const caps = buildCaptions(list, { video_w: w, video_h: h, duration: 30, style: { preset, keywords: ['效率', '省时间'] } });
      assert.equal(caps.map((c) => c.text).join('').replace(/\s/g, ''), LINES.join('').replace(/。/g, ''));
    }
  }
  assert.deepEqual(checkKeywords(list, ['效率', 'ai', '不存在', '35%']), { used: ['效率', 'ai', '35%'], unknown: ['不存在'] });
  assert.ok('涨了35%'.match(subtitleStyle(1920, { preset: 'pop' }).keyword_re).includes('35%'));
  assert.equal(subtitleStyle(1920, { preset: 'classic' }).keyword_re, null);
  const old = subtitleStyle(1920, { font_size: 90, color: '#FFD700', y_ratio: 0.5, max_chars: 12 });
  assert.deepEqual([old.font_size, old.color, old.y_ratio, old.max_chars], [90, '#FFD700', 0.5, 12]);
  assert.equal(subtitleStyle(1920, { preset: 'toString' }).max_chars, 10);
  await renderSubs({ words: list, segments: [{ start: 0, end: 30, out_start: 0 }], duration: 30, video_w: 108, video_h: 192, out_dir: path.join(TMP, 'subs'), style: { preset: 'box', keywords: ['(.*', '效率'] } });
});

test('网页版没有渲染器：加卡片马上说清楚，不先花模型的钱', async () => {
  setFrameRenderer(null);
  const n = asks.length;
  await assert.rejects(() => tools.add_visuals.exec({ video_id: 's1' }, {}), /Mac 应用/);
  assert.equal(asks.length, n);
});

test('实测修复：识别结果把 10 拆成 1、0，字幕和卡片核对都要当成 10；"剪辑"不拆成两行', async () => {
  const { joinTokens, chunkWords } = await import('../server/subs.js');
  assert.equal(joinTokens(['只要', '1', '0', '分钟', '提升了', '9', '0', '%。']), '只要10分钟提升了90%。');
  assert.equal(joinTokens(['1', '0', '0', '块']), '100块');
  assert.equal(joinTokens(['2019', '2020']), '2019 2020');
  const w = ['很多', '人', '以为', 'AI', '剪', '辑', '会把', '重点', '剪掉'].map((x, i) => ({ w: x, s: i * 0.2, e: i * 0.2 + 0.2 }));
  for (const max of [8, 9, 10, 12]) assert.ok(!chunkWords(w, max, 0.6).some((c) => c.text.endsWith('剪')), `${max} 字一行时拆开了"剪辑"`);
});

// ---------- 第一轮三方审查发现的问题 ----------
test('审查修复：只调字号时，字幕样式和高亮词保持不变；换成纯色样式时高亮词先收着', async () => {
  const a = await tools.burn_subtitles.exec({ video_id: 's1', style: 'pop', keywords: ['省时间'] }, {});
  const b = await tools.burn_subtitles.exec({ video_id: a.video_id, font_size: 40 }, {});
  assert.deepEqual(session.videos.get(b.video_id).recipe.subtitle, { preset: 'pop', keywords: ['省时间'], font_size: 40 });
  const c = await tools.burn_subtitles.exec({ video_id: b.video_id, style: 'bold' }, {});
  assert.deepEqual(session.videos.get(c.video_id).recipe.subtitle, { spare_keywords: ['省时间'], preset: 'bold' });
});

test('审查修复：加卡片中途失败，原来暂存的卡片还在', async () => {
  const v = await editor.makeOutput('t', async (out) => { fs.copyFileSync(SRC, out); return { map: [{ source_id: 's1', start: 0, end: 5, out_start: 0 }], recipe: {} }; });
  v.parked = { theme: 'clean', sfx: 'off', items: [{ id: 'old' }] };
  const [w] = inserts.spokenWords(session.videos.get('s1'));
  const item = { id: 'n1', ...inserts.anchorOf(w, w), template: 'keyword', params: { word: '字' }, layout: 'full' };
  setFrameRenderer({ renderClips: async () => { throw new Error('停下'); } });
  await assert.rejects(() => editor.setInserts(v, { theme: 'night', sfx: 'off', items: [item] }), /停下/);
  assert.equal(v.parked.items[0].id, 'old');
  const same = await editor.setInserts(v, { theme: 'clean', sfx: 'off', items: [] });
  assert.equal(same, v);
  assert.equal(v.parked, undefined);
});

test('审查修复：HDR 视频叠卡片时先转成普通画面，输出颜色标记正确', async () => {
  const hdr = path.join(TMP, 'hdr.mp4');
  ff('-f', 'lavfi', '-i', 'color=c=0x8090a0:s=270x480:r=30:d=6', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-vf', 'setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc', '-c:a', 'aac', hdr);
  assert.equal((await probe(hdr)).hdr, true);
  setFrameRenderer({ renderClips: async ({ composition, clips }) => { for (const c of clips) ff('-f', 'lavfi', '-i', `color=c=red:s=${composition.width}x${composition.height}:r=30:d=4`, '-pix_fmt', 'yuv420p', c.outPath); return { frames: 1 }; } });
  session.videos.set('s9', { ...s1, id: 's9', path: hdr, ...(await probe(hdr)) });
  const w = inserts.spokenWords(session.videos.get('s9'))[0];
  const out = path.join(TMP, 'hdr-out.mp4');
  await inserts.renderInserts(session.videos.get('s9'), { theme: 'paper', sfx: 'off', items: [{ id: 'h', ...inserts.anchorOf(w, w), template: 'keyword', params: { word: '亮' }, layout: 'pip' }] }, out);
  assert.equal((await probe(out)).hdr, undefined);
  for (const { video } of [await editor.addSubtitles(session.videos.get('s9'), {}), await editor.applyColor(session.videos.get('s9'), { preset: 'neutral_punch' })]) {
    assert.equal((await probe(video.path)).hdr, undefined, '只加字幕、只调色也要转成普通画面');
  }
  assert.ok(isRed(pixel(out, 1, 20, 20)));
  session.videos.delete('s9');
});

// ---------- Gemini 审查发现的问题 ----------
const paint = { renderClips: async ({ composition, clips }) => { for (const c of clips) { const s = composition.shots[c.shot]; ff('-f', 'lavfi', '-i', `color=c=red:s=${composition.width}x${composition.height}:r=30:d=${s.end - s.start}`, '-pix_fmt', 'yuv420p', c.outPath); } return { frames: 1 }; }, inspect: async ({ times }) => times.map((time) => ({ time, issues: [] })) };

test('审查修复：宽高是奇数、声音没压缩的录屏 MOV，加卡片、字幕、调色都能出片', async () => {
  const mov = path.join(TMP, 'rec.mov');
  ff('-f', 'lavfi', '-i', 'color=c=0x2040c0:s=271x481:r=30:d=6', '-f', 'lavfi', '-i', 'sine=f=300:d=6', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv444p', '-c:a', 'pcm_s16le', mov);
  setFrameRenderer(paint);
  session.videos.set('s7', { ...s1, id: 's7', path: mov, ...(await probe(mov)) });
  const w = inserts.spokenWords(session.videos.get('s7'))[0];
  const item = { id: 'odd', ...inserts.anchorOf(w, w), template: 'keyword', params: { word: '好' }, layout: 'pip' };
  const v = await editor.setInserts(session.videos.get('s7'), { theme: 'paper', sfx: 'off', items: [item] });
  const { video: sub } = await editor.addSubtitles(session.videos.get('s7'), {});
  const { video: col } = await editor.applyColor(session.videos.get('s7'), { preset: 'bw_film' });
  for (const x of [v, sub, col]) {
    const info = await probe(x.path);
    assert.deepEqual([info.width, info.height, info.hasAudio], [270, 480, true]);
    assert.ok(Math.abs(info.duration - 6) < 0.15);
  }
  session.videos.delete('s7');
});

test('审查修复：两个独立的数不粘在一起；换成纯色样式不留黄字，换回来重点词还在；大小写、空格不影响高亮', async () => {
  const { joinTokens, switchStyle } = await import('../server/subs.js');
  assert.equal(joinTokens(['iPhone', '15', '3', '倍']), 'iPhone 15 3倍');
  assert.equal(joinTokens(['2024', '5月']), '2024 5月');
  const plain = switchStyle({ preset: 'pop', keywords: ['AI工具'], font_size: 40 }, 'classic');
  assert.deepEqual(plain, { preset: 'classic', spare_keywords: ['AI工具'] });
  assert.equal(subtitleStyle(1920, plain).keyword_re, null);
  assert.deepEqual(switchStyle(plain, 'pop'), { preset: 'pop', keywords: ['AI工具'] });
  assert.equal('第三步 检查'.match(subtitleStyle(1920, { preset: 'pop', keywords: ['三步'] }).keyword_re), null, '“第三步”不能只标黄后两个字');
  assert.ok('分三步'.match(subtitleStyle(1920, { preset: 'pop', keywords: ['三步'] }).keyword_re));
  assert.ok('用 ai 工具剪'.match(subtitleStyle(1920, { preset: 'pop', uppercase: false, keywords: ['AI工具'] }).keyword_re));
});

test('审查修复：片尾放不下的卡片不影响前一张；加的卡片放不上就直说，原来的视频不动', async () => {
  setFrameRenderer(paint);
  const list = inserts.spokenWords(s1);
  const item = (id, a, b) => ({ id, ...inserts.anchorOf(list[a], list[b]), template: 'keyword', params: { word: '字' }, layout: 'full' });
  const last = list.length - 1;
  const short = { ...s1, id: 's1', duration: list[last].e };
  const alone = inserts.placeInserts(short, [item('a', last - 6, last - 5)]).placed[0];
  const both = inserts.placeInserts(short, [item('a', last - 6, last - 5), item('b', last - 1, last)]);
  assert.equal(both.placed.length, 1);
  assert.equal(both.placed[0].end, alone.end);
  const n = session.videos.size;
  const one = await tools.edit_visual.exec({ video_id: 's1', action: 'add', text: '第一步先导入', template: 'keyword', params: { word: '导入', explain: '一句话解释' } }, {});
  await assert.rejects(() => tools.edit_visual.exec({ video_id: one.video_id, action: 'add', text: '先导入', template: 'keyword', params: { word: '导入', explain: '一句话解释' } }, {}), /放不上.*离得太近/);
  assert.equal(session.videos.size, n + 1);
});

test('审查修复：跨过剪辑接口选一句话，卡片只跟前半句，不会变成空卡片', async () => {
  setFrameRenderer(paint);
  const v = await editor.makeOutput('swap', async (out) => { fs.copyFileSync(SRC, out); return { map: [{ source_id: 's1', start: 21, end: 24, out_start: 0 }, { source_id: 's1', start: 0, end: 3, out_start: 3 }], recipe: {} }; });
  const r = await tools.edit_visual.exec({ video_id: v.id, action: 'add', text: '真的很省时间大家好', template: 'keyword', params: { word: '省时间', explain: '一句话解释' } }, {});
  assert.equal(r.cards[0].spoken.replace(/。/g, ''), '真的很省时间');
  assert.equal(r.cards[0].not_shown, undefined);
});

test('审查修复（字幕）：几百条短字幕也不越来越提前', async () => {
  const list = Array.from({ length: 400 }, (_, i) => ({ w: '字。', s: i * 0.3337, e: i * 0.3337 + 0.3301 }));
  const dir = path.join(TMP, 'drift');
  await renderSubs({ words: list, segments: [{ start: 0, end: 140, out_start: 0 }], duration: 140, video_w: 54, video_h: 96, out_dir: dir, style: {} });
  const caps = buildCaptions(list, { video_w: 54, video_h: 96, duration: 140, style: {} });
  let t = 0, k = 0;
  const rows = fs.readFileSync(path.join(dir, 'subs.ffconcat'), 'utf-8').split('\n');
  rows.forEach((x, i) => {
    if (!x.startsWith('file')) return;
    if (/c\d+\.png/.test(x)) { assert.ok(Math.abs(t - caps[k].s) < 0.012, `第 ${k} 条差了 ${t - caps[k].s}`); k++; }
    const d = Number(rows[i + 1].split(' ')[1]); assert.ok(d > 0); t += d;
  });
  assert.equal(k, caps.length);
});

test('审查修复：口播里的数字改了，写着旧数字的卡片不再放；同名图片换了内容，卡片要重画', async () => {
  const hit = inserts.spokenWords(s1).filter((w) => w.s >= 7 && w.s < 10);
  const item = { id: 'n', ...inserts.anchorOf(hit[0], hit.at(-1)), template: 'big_number', params: { value: '35%', label: '效率' }, layout: 'full', facts: ['35'] };
  assert.equal(inserts.placeInserts(s1, [item]).placed.length, 1);
  const i = words.findIndex((w) => w.w.startsWith('35'));
  const d = loadDraft(s1);
  saveDraft(s1, { ...d.doc, fixes: { [i]: '53%。' } });
  assert.match(inserts.placeInserts(s1, [item]).skipped[0].reason, /数字/);
  saveDraft(s1, d.doc);
  const { imagesOf } = await import('../server/explainer/render.js');
  const img = path.join(TMP, 'a.png');
  session.videos.set('i1', { id: 'i1', kind: 'source', path: img, url: '/i1' });
  const key = () => imagesOf([{ template: 'image_focus', params: { image: 'i1' } }]).imageKeys.i1;
  fs.writeFileSync(img, 'aaaa'); const one = key();
  const st = fs.statSync(img);
  fs.writeFileSync(img, 'bbbb'); fs.utimesSync(img, st.atime, st.mtime);
  assert.notEqual(key(), one);
  session.videos.delete('i1');
});

// ---------- 第二轮三方审查发现的问题 ----------
test('二轮审查：宽高是奇数的录屏能剪；多条声音轨只带第一条', async () => {
  const mov = path.join(TMP, 'odd-cut.mov');
  ff('-f', 'lavfi', '-i', 'color=c=0x2040c0:s=271x481:r=30:d=8', '-f', 'lavfi', '-i', 'sine=f=300:d=8', '-f', 'lavfi', '-i', 'sine=f=500:d=8', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv444p', '-c:a:0', 'aac', '-c:a:1', 'pcm_s16le', mov);
  setFrameRenderer(paint);
  const src = { ...s1, id: 's6', path: mov, ...(await probe(mov)), words: words.filter((w) => w.e < 8) };
  session.videos.set('s6', src);
  const { video } = await editor.trimSource(src, { cut: [{ start: 0, end: 1.2, text: '大家好。' }] });
  assert.deepEqual([video.width, video.height], [270, 480]);
  const w = inserts.spokenWords(src)[0];
  const v = await editor.setInserts(src, { theme: 'paper', sfx: 'off', items: [{ id: 'm', ...inserts.anchorOf(w, w), template: 'keyword', params: { word: '好' }, layout: 'full' }] });
  const { ffprobePath } = await import('../server/media.js').then((m) => ({ ffprobePath: m.ffprobePath }));
  if (ffprobePath) assert.equal(execFileSync(ffprobePath(), ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', v.path]).toString().trim(), 'aac');
  session.videos.delete('s6');
});

test('二轮审查：剪完卡片没放上要如实告诉 AI 和界面，加上字幕也一样', async () => {
  setFrameRenderer(paint);
  saveDraft(s1, emptyDoc(), { baseId: null });
  const one = await tools.edit_visual.exec({ video_id: 's1', action: 'add', text: '第二步说需求', template: 'keyword', params: { word: '说', explain: '一句话解释' } }, {});
  const i = words.findIndex((w) => w.s >= 14);
  const until = words.findLastIndex((w) => w.s < 17.4);
  assert.ok(one.cards[0].start > 13);
  const r = await tools.trim_speech.exec({ source_id: 's1', cut: [{ start: words[i].s, end: words[until].e, text: '第二步说需求。' }] }, {});
  assert.match(r.cards_not_shown[0].reason, /剪掉/);
  const v = session.videos.get(r.video_id);
  assert.equal(v.cards_skipped.length, 1);
  assert.equal((await editor.addSubtitles(v, {})).video.cards_skipped.length, 1);
  assert.equal((await tools.list_media.exec({}, {})).find((x) => x.id === r.video_id).visual_cards, 0);
  // 去掉收着的卡片，然后点停止：要还回来
  const before = editor.markTurn();
  await editor.setInserts(v, { theme: 'clean', sfx: 'off', items: [] });
  assert.equal(v.parked, undefined);
  assert.equal(editor.undoTurn(before), true);
  assert.equal(v.parked.items.length, 1);
  assert.equal(v.cards_skipped.length, 1);
});

test('二轮审查：主人的动画调色后仍只有主人能看，也还能导出字幕', async () => {
  const { ownerOnly } = await import('../server/state.js');
  const snapshot = { id: 'ex', shots: [{ narration: '你好世界', start: 0, end: 3, audioStart: 0.2, audioDur: 2 }] };
  const mk = (over) => editor.makeOutput('anim', async (out) => { fs.copyFileSync(SRC, out); return { explainer: 'ex', snapshot, ...over }; });
  const { video } = await editor.applyColor(await mk({}), { preset: 'bw_film' });
  assert.equal(ownerOnly(video), true);
  editor.commitVersion(video);
  assert.match(editor.finalSrt(), /你好世界/);
  const g = await mk({ snapshot: { ...snapshot, guest: true } });
  assert.equal(ownerOnly((await editor.applyColor(g, { preset: 'bw_film' })).video), false, '访客自己做的，调色后访客还能看');
  assert.equal(ownerOnly(await editor.makeOutput('c', async (out) => { fs.copyFileSync(SRC, out); return { map: [{ source_id: g.id, start: 0, end: 3, out_start: 0 }] }; })), false);
});

test('二轮审查：删掉的暂存卡片不会在改字幕、调色后又冒出来；index 写 0 不会清空全部卡片', async () => {
  setFrameRenderer(paint);
  const [w] = inserts.spokenWords(s1);
  const item = { id: 'z', ...inserts.anchorOf(w, w), template: 'keyword', params: { word: '字', explain: '解释' }, layout: 'full' };
  const cut = await editor.makeOutput('t', async (out) => { fs.copyFileSync(SRC, out); return { map: [{ source_id: 's1', start: 7, end: 12, out_start: 0 }], recipe: {} }; });
  const parked = await editor.setInserts(cut, { theme: 'clean', sfx: 'off', items: [item] });
  const { video: sub } = await editor.addSubtitles(parked, {});
  assert.equal(sub.parked.items.length, 1);
  const gone = await editor.setInserts(sub, { theme: 'clean', sfx: 'off', items: [] });
  assert.equal(gone.parked, undefined);
  assert.equal((await editor.addSubtitles(gone, { preset: 'box' })).video.parked, undefined);
  assert.equal((await editor.applyColor(gone, { preset: 'bw_film' })).video.parked, undefined);
  assert.equal((await editor.applyColor(sub, { preset: 'bw_film' })).video.parked.items.length, 1, '没删的还收着');
  await assert.rejects(() => tools.edit_visual.exec({ video_id: sub.id, action: 'remove', index: 0 }, {}), /没有第 0 张/);
});

test('二轮审查：同一步里定稿之后才出错，定稿那版的底层还在，换字幕不会叠两层', async () => {
  let v;
  await assert.rejects(() => editor.keepOutputsOnSuccess(async () => {
    v = (await editor.applyColor(s1, { preset: 'bw_film' })).video;
    v = (await editor.addSubtitles(v, {})).video;
    editor.commitVersion(v);
    throw new Error('后面出错');
  }), /后面出错/);
  assert.ok(session.videos.has(v.from));
  assert.equal((await editor.addSubtitles(v, { preset: 'box' })).video.from, v.from);
});

test('二轮审查：纯音频马上说不能加卡片，不花模型的钱；AI 能看到当前成品的卡片清单；没命中的高亮词不清掉原来的', async () => {
  setFrameRenderer(paint);
  session.videos.set('s5', { ...s1, id: 's5', width: 0, height: 0 });
  const n = asks.length;
  await assert.rejects(() => tools.add_visuals.exec({ video_id: 's5' }, {}), /只有声音/);
  await assert.rejects(() => tools.edit_visual.exec({ video_id: 's5', action: 'add', text: '大家好' }, {}), /只有声音/);
  assert.equal(asks.length, n);
  session.videos.delete('s5');
  const r = await tools.edit_visual.exec({ video_id: 's1', action: 'add', text: '真的很省时间', template: 'keyword', params: { word: '省时间', explain: '解释' } }, {});
  const a = await tools.burn_subtitles.exec({ video_id: r.video_id, style: 'pop', keywords: ['省时间'] }, {});
  const b = await tools.burn_subtitles.exec({ video_id: a.video_id, keywords: ['没说过'] }, {});
  assert.deepEqual(session.videos.get(b.video_id).recipe.subtitle.keywords, ['省时间']);
  editor.commitVersion(session.videos.get(b.video_id));
  assert.equal((await tools.list_media.exec({}, {})).find((x) => x.current_final).visual_cards[0].title, '省时间');
});

test('二轮审查：改错字里有表情符号，后面的句子仍能对准；起止时间一样的词分页时不漏', async () => {
  setFrameRenderer(paint);
  const d = loadDraft(s1);
  saveDraft(s1, { ...d.doc, cutWords: [], fixes: { 0: '😀😀😀大' } });
  const r = await tools.edit_visual.exec({ video_id: 's1', action: 'add', text: '第一步先导入', template: 'keyword', params: { word: '导入', explain: '解释' } }, {});
  assert.equal(r.cards[0].spoken, '第一步先导入。');
  saveDraft(s1, d.doc);
  const { pageOf } = await import('../server/tools.js');
  assert.match(pageOf(s1, [{ w: '前', s: 1, e: 1.5 }, { w: '零', s: 2, e: 2 }, { w: '后', s: 2.1, e: 2.4 }], 2).text, /零/);
});
