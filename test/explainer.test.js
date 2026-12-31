// 第 2 版（动画讲解视频）mock 测试：不调用模型、不渲染，只测纯逻辑
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-exp-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');

const { TEMPLATES, THEMES, TEMPLATE_IDS } = await import('../web/explainer/catalog.js');
const { RENDERERS } = await import('../web/explainer/templates.js');
const { THEME_STYLES } = await import('../web/explainer/themes.js');
const { captionChunks, countUp, spring } = await import('../web/explainer/kit.js');
const { normalizeStoryboard, extractJson, cleanNarration, guardFacts, numbersIn, MAX_SHOTS } = await import('../server/explainer/validate.js');
const { layoutShots, LEAD_IN, MIN_SHOT } = await import('../server/explainer/timeline.js');
const { sampleTimes } = await import('../server/explainer/qa.js');
const project = await import('../server/explainer/project.js');
const { ttsText, ttsCost } = await import('../server/explainer/tts.js');
const { looksBlank } = await import('../desktop/frame-utils.mjs');

const shot = (template, params, narration = '这是一句口播') => ({ narration, template, params });
const ex = (id) => TEMPLATES.find((t) => t.id === id).example;

// ---------- 模板目录 ----------
test('模板目录：20 个模板，每个都有画法、用途、参数表和能通过校验的示例', () => {
  assert.equal(TEMPLATES.length, 20);
  for (const t of TEMPLATES) {
    assert.ok(RENDERERS[t.id], `${t.id} 缺少画法`);
    assert.ok(t.use && t.name && Object.keys(t.params).length, `${t.id} 说明不全`);
  }
  for (const k of Object.keys(THEMES)) assert.ok(THEME_STYLES[k], `${k} 缺少配色`);
  const sb = normalizeStoryboard({ theme: 'paper', shots: TEMPLATES.map((t) => shot(t.id, t.example)) }, { images: ['s1'] });
  assert.equal(sb.ok, true);
  assert.equal(sb.storyboard.shots.length, TEMPLATES.length); // 20 个模板全部可保留
  // 超过 MAX_SHOTS（24）时保留最后一个 ending 镜头，不把结尾砍掉
  const many = Array.from({ length: MAX_SHOTS + 3 }, (_, i) => shot('quote', { quote: `第${i + 1}句` }));
  many.push(shot('ending', { headline: '最后收尾' }));
  const capped = normalizeStoryboard({ theme: 'paper', shots: many });
  assert.equal(capped.ok, true);
  assert.equal(capped.storyboard.shots.length, MAX_SHOTS);
  assert.equal(capped.storyboard.shots[MAX_SHOTS - 1].template, 'ending');
  assert.ok(capped.fixes.some((f) => f.includes('保留结尾镜头')));
});

// ---------- 分镜校验与修正 ----------
test('分镜：超长文字截断并记录修正', () => {
  const r = normalizeStoryboard({ theme: 'night', shots: [
    shot('title', { title: '一二三四五六七八九十一二三四五六七八' }),
    shot('bullets', ex('bullets')), shot('ending', { headline: '结束' }),
  ] });
  assert.equal(r.ok, true);
  assert.equal([...r.storyboard.shots[0].params.title].length, 16);
  assert.ok(r.fixes.some((f) => f.includes('截断')));
});

test('分镜：未知模板 / 缺必填参数 → 换成金句兜底，不报错', () => {
  const r = normalizeStoryboard({ theme: 'x', shots: [
    shot('nope', {}, '未知模板这一句'), shot('bullets', { heading: '缺 points' }, '缺参数这一句'), shot('ending', { headline: '好' }),
  ] });
  assert.equal(r.ok, true);
  assert.equal(r.storyboard.theme, 'paper');
  assert.equal(r.storyboard.shots[0].template, 'quote');
  assert.equal(r.storyboard.shots[1].params.quote, '缺参数这一句');
});

test('分镜：镜头太少、不是对象 → 结构错误（需要重写）', () => {
  assert.equal(normalizeStoryboard({ shots: [shot('title', { title: 'a' })] }).ok, false);
  assert.equal(normalizeStoryboard('坏的').ok, false);
  assert.equal(normalizeStoryboard({}).ok, false);
});

test('分镜：图片模板只能用用户导入的图片', () => {
  const r = normalizeStoryboard({ shots: [shot('image_focus', { image: 's9', caption: '图' }), shot('title', { title: 't' }), shot('ending', { headline: 'e' })] }, { images: ['s1'] });
  assert.equal(r.storyboard.shots[0].template, 'quote');
  const ok = normalizeStoryboard({ shots: [shot('image_focus', { image: 's1', caption: '图' }), shot('title', { title: 't' }), shot('ending', { headline: 'e' })] }, { images: ['s1'] });
  assert.equal(ok.storyboard.shots[0].template, 'image_focus');
});

test('分镜：连续 3 次同一模板只提示不修改', () => {
  const r = normalizeStoryboard({ shots: [shot('quote', { quote: 'a' }), shot('quote', { quote: 'b' }), shot('quote', { quote: 'c' })] });
  assert.equal(r.ok, true);
  assert.ok(r.fixes.some((f) => f.includes('连续 3 次')));
});

test('防编造：需求里没有的数字、出处、账号会被拦下，但中文数字不会误杀', () => {
  const fixes = [];
  assert.equal(guardFacts('ring', { percent: 80, label: 'x' }, '讲讲开头三秒', '镜头1', fixes), null);
  assert.deepEqual(guardFacts('ring', { percent: 80, label: 'x' }, '有 80% 的人会划走', '镜头1', fixes), { percent: 80, label: 'x' });
  assert.deepEqual(guardFacts('ring', { percent: 80, label: 'x' }, '百分之八十的时间花在粗剪上', '镜头1', fixes), { percent: 80, label: 'x' });
  assert.deepEqual(guardFacts('big_number', { value: '3步', label: '搞定' }, '只要三步就能搞定', '镜头2', fixes), { value: '3步', label: '搞定' });
  assert.equal(guardFacts('big_number', { value: '3倍', label: 'x' }, '快了 2 倍', '镜头2', fixes), null);
  assert.equal(guardFacts('big_number', { value: '1倍', label: 'x' }, '介绍一下这个产品', '镜头2', fixes), null); // "一下"里的"一"不误当数字 1
  assert.equal(guardFacts('bar_chart', { heading: 'h', bars: [{ label: 'a', value: 120 }, { label: 'b', value: 3 }] }, '手动 120 分钟，小剪 3 分钟', '镜头3', fixes).heading, 'h');
  assert.equal(guardFacts('quote', { quote: 'q', source: '某某' }, '需求', '镜头4', fixes).source, undefined);
  assert.equal(guardFacts('ending', { headline: 'h', handle: '@小剪' }, '我的账号是小剪', '镜头5', fixes).handle, '@小剪');
  assert.equal(guardFacts('ending', { headline: 'h', handle: '@别人' }, '需求', '镜头5', fixes).handle, undefined);
  assert.ok(numbersIn('一百二十人，百分之八十，三点五倍').has('120'));
  assert.ok(numbersIn('一百二十人，百分之八十，三点五倍').has('3.5'));
  // 整条分镜里编造的数字镜头会被换成兜底模板
  const r = normalizeStoryboard({ shots: [shot('big_number', { value: '99%', label: '的人' }, '几乎所有人'), shot('title', { title: 't' }), shot('ending', { headline: 'e' })] }, { brief: '介绍一下' });
  assert.equal(r.storyboard.shots[0].template, 'quote');
});

test('口播清洗与 JSON 提取', () => {
  assert.equal(cleanNarration('看 https://x.com **这里**（注释）好'), '看 这里好');
  assert.equal(cleanNarration('介绍 AI（人工智能）的能力（画面：淡入）'), '介绍 AI（人工智能）的能力');
  assert.deepEqual(extractJson('好的：\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('前言 {"b":2} 后记'), { b: 2 });
  assert.equal(extractJson('没有 JSON'), null);
  assert.equal(ttsText('你好✨**世界**'), '你好世界');
  assert.ok(Math.abs(ttsCost({ input_tokens: 67, output_tokens: 171 }) - 0.0021525) < 1e-9);
});

// ---------- 时间轴 ----------
test('时间轴：镜头时长 = 开口前停顿 + 配音 + 留白，短句不短于最短时长，首尾相接', () => {
  const out = layoutShots([{ audioDur: 3 }, { audioDur: 0.5 }, { audioDur: 2 }]);
  assert.equal(out[0].start, 0);
  assert.ok(Math.abs(out[0].end - (LEAD_IN + 3 + 0.35)) <= 1 / 30);
  assert.ok(out[1].end - out[1].start >= MIN_SHOT - 0.001);
  assert.equal(out[1].start, out[0].end);
  assert.equal(out[2].start, out[1].end);
  assert.ok(out[2].end - out[2].start > LEAD_IN + 2 + 0.35); // 最后一个镜头多停一会儿
  assert.ok(out.every((s) => s.audioStart === LEAD_IN));
});

test('字幕切分：按标点切、超长硬切、时间按字数比例分配', () => {
  const c = captionChunks('第一句话，第二句稍微长一点点。', 15);
  assert.equal(c.length, 2);
  assert.equal(c[0].text, '第一句话');
  assert.equal(c[0].start, 0);
  assert.equal(c[1].end, 1);
  assert.ok(captionChunks('一'.repeat(40), 15).every((x) => [...x.text].length <= 15));
  assert.equal(countUp('80%', 1), '80%');
  assert.equal(countUp('1.5倍', 0), '0.0倍');
  assert.equal(countUp('十万', 0.5), '十万');
  assert.equal(spring(0), 0);
  assert.ok(Math.abs(spring(3) - 1) < 0.01);
});

// ---------- 质检抽帧时刻 ----------
test('质检抽帧时刻：每个镜头取动画停稳区间内', () => {
  const times = sampleTimes([{ start: 0, end: 4 }, { start: 4, end: 6 }]);
  assert.ok(times[0] > 2 && times[0] < 4 && times[1] < 6);
});

// ---------- 项目文件 ----------
test('项目文件：保存后可读回；损坏时备份并报错；非法编号拒绝', () => {
  const p = { id: project.newProjectId(), shots: [{ id: 's1', narration: 'a' }], status: 'draft' };
  project.saveProject(p);
  assert.equal(project.loadProject(p.id).shots[0].narration, 'a');
  assert.equal(project.loadProject(p.id).schema_version, project.SCHEMA_VERSION);
  assert.deepEqual(project.listProjects(), [p.id]);
  fs.writeFileSync(path.join(project.projectDir(p.id), 'project.json'), '{坏');
  assert.throws(() => project.loadProject(p.id), /损坏/);
  assert.throws(() => project.loadProject('../etc'), /编号不对/);
});

test('空白帧判断：纯黑 / 透明算空白，有颜色不算', () => {
  assert.equal(looksBlank(Buffer.alloc(4 * 1000)), true);
  const b = Buffer.alloc(4 * 1000);
  b[4 * 500] = 30;
  assert.equal(looksBlank(b), false);
});

test('同一项目的任务排队执行，不会同时跑（防止并行修改互相覆盖文件）', async () => {
  const { withProjectLock } = await import('../server/explainer/pipeline.js');
  const log = [];
  const job = (name, ms) => () => new Promise((r) => { log.push(`${name}+`); setTimeout(() => { log.push(`${name}-`); r(name); }, ms); });
  const failing = () => Promise.reject(new Error('坏了'));
  const results = await Promise.allSettled([
    withProjectLock('p1', job('a', 30)), withProjectLock('p1', failing), withProjectLock('p1', job('b', 5)),
    withProjectLock('p2', job('x', 1)),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  const p1 = log.filter((x) => /^[ab]/.test(x));
  assert.deepEqual(p1, ['a+', 'a-', 'b+', 'b-']); // a 完全结束后 b 才开始，前一个失败也不影响后一个
  assert.ok(log.indexOf('x+') < log.indexOf('a-')); // 不同项目互不等待
});
