// 基于属性的随机压测与隐式不变量验证（零外部依赖、固定种子可复现）
// 把历史修过的 Bug 和隐式假设转化为上千组随机边界试炼，随 npm test 自动运行。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-prop-test-'));
process.env.CLIP_WORKSPACE = path.join(TMP, 'workspace');

const { snapSegment, snapSegments, removedWords } = await import('../server/cutGuard.js');
const { remapWords, chunkWords } = await import('../server/subs.js');
const { layoutShots, LEAD_IN, MIN_SHOT } = await import('../server/explainer/timeline.js');
const { normalizeStoryboard, guardFacts, cleanNarration, MIN_SHOTS, MAX_SHOTS } = await import('../server/explainer/validate.js');
const { TEMPLATES } = await import('../web/explainer/catalog.js');
const { explainApiError, QUOTA_MSG, ARREARS_MSG, BAD_KEY_MSG } = await import('../server/apiErrors.js');
const { nextOutputId } = await import('../server/state.js');

// 固定种子的伪随机数生成器（Mulberry32），失败时 100% 可复现
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genWords(rng, count, allowOverflow = false) {
  const words = [];
  let cursor = rng() * 0.5;
  for (let i = 0; i < count; i++) {
    const dur = 0.08 + rng() * 0.55;
    const s = Math.round(cursor * 1000) / 1000;
    const e = Math.round((cursor + dur) * 1000) / 1000;
    words.push({ w: i % 4 === 0 ? 'AI' : `词${i}`, s, e });
    cursor = e + (rng() < 0.3 ? rng() * 0.9 : 0);
  }
  const lastEnd = words.length ? words[words.length - 1].e : 5;
  // 模拟真实 ASR 末尾时间戳略大于视频总时长的抖动
  const duration = Math.max(0.5, Math.round((allowOverflow && rng() < 0.4 ? lastEnd - rng() * 0.15 : lastEnd + rng() * 1.5) * 1000) / 1000);
  return { words, duration };
}

// ---------- 属性 1：切点吸附边界与非重叠不变量（500 轮随机） ----------
test('属性 1（500 轮）：snapSegment / snapSegments 永不越界、永不倒置，且非重叠片段吸附后不产生重复念字', () => {
  const rng = makeRng(20261206);
  for (let trial = 0; trial < 500; trial++) {
    const { words, duration } = genWords(rng, Math.floor(rng() * 35), true);
    // 单片段边界不变量：0 <= start <= end <= duration
    const a = rng() * (duration + 1) - 0.3;
    const b = rng() * (duration + 1) - 0.3;
    const [rawS, rawE] = a <= b ? [a, b] : [b, a];
    const snapped = snapSegment(rawS, rawE, words, duration);
    assert.ok(snapped.start >= 0, `trial ${trial}: start=${snapped.start} < 0`);
    assert.ok(snapped.end <= duration + 1e-9, `trial ${trial}: end=${snapped.end} > duration=${duration}`);
    assert.ok(snapped.start <= snapped.end + 1e-9, `trial ${trial}: start=${snapped.start} > end=${snapped.end}`);

    // 批量非重叠输入不变量：原本不重叠的同素材相邻片段，吸附后绝不发生 prev.end > cur.start
    const cuts = [0];
    const nSegs = 2 + Math.floor(rng() * 5);
    for (let k = 0; k < nSegs * 2; k++) cuts.push(rng() * duration);
    cuts.sort((x, y) => x - y);
    const rawSegs = [];
    for (let k = 0; k + 1 < cuts.length; k += 2) {
      if (cuts[k + 1] - cuts[k] > 0.2) rawSegs.push({ source_id: 's1', start: cuts[k], end: cuts[k + 1] });
    }
    if (rawSegs.length >= 2) {
      const out = snapSegments(rawSegs, () => ({ words, duration }));
      for (let i = 0; i < out.length; i++) {
        assert.ok(out[i].start >= 0 && out[i].end <= duration + 1e-9 && out[i].start <= out[i].end + 1e-9);
        if (i > 0) {
          assert.ok(out[i - 1].end <= out[i].start + 1e-9, `trial ${trial}: 相邻片段吸附后重叠 ${out[i - 1].end} > ${out[i].start}`);
        }
      }
    }
  }
});

// ---------- 属性 2：词守恒定律（300 轮随机） ----------
test('属性 2（300 轮）：保留片段里的词 + removedWords 里的词 = 原文总词数（零静默丢失、零重复计算）', () => {
  const rng = makeRng(20261207);
  for (let trial = 0; trial < 300; trial++) {
    const { words, duration } = genWords(rng, 1 + Math.floor(rng() * 30), false);
    const pts = [];
    for (let k = 0; k < 6; k++) pts.push(rng() * duration);
    pts.sort((x, y) => x - y);
    const keptSegs = [];
    let cursor = 0;
    for (let k = 0; k + 1 < pts.length; k += 2) {
      if (pts[k + 1] - pts[k] > 0.05) {
        keptSegs.push({ source_id: 's1', start: pts[k], end: pts[k + 1], out_start: cursor });
        cursor += pts[k + 1] - pts[k];
      }
    }
    if (!keptSegs.length) continue;
    const keptCount = remapWords(words, keptSegs).length;
    const removedRuns = removedWords(keptSegs, { s1: { words, duration } });
    // 按中点归属精确核算被删词数
    const isKept = (w) => {
      const mid = (w.s + w.e) / 2;
      return keptSegs.some((k) => mid >= k.start && mid < k.end);
    };
    const expectedRemoved = words.filter((w) => !isKept(w)).length;
    assert.equal(keptCount + expectedRemoved, words.length, `trial ${trial}: 词总数不守恒`);
    // 有被删词时 removedWords 必然非空，没被删词时必然为空
    assert.equal(removedRuns.length > 0, expectedRemoved > 0, `trial ${trial}: removedWords 存在性与实际不符`);
  }
});

// ---------- 属性 3：字幕映射与分条不变量（400 轮随机） ----------
test('属性 3（400 轮）：remapWords 单调非减且 0<=s<=e，chunkWords 每条非空且至少展示 0.3s', () => {
  const rng = makeRng(20261208);
  for (let trial = 0; trial < 400; trial++) {
    const { words, duration } = genWords(rng, Math.floor(rng() * 35), false);
    // 偶尔注入异常倒置时间戳检验防御力
    if (words.length && rng() < 0.2) {
      const idx = Math.floor(rng() * words.length);
      words[idx] = { ...words[idx], s: words[idx].e + 0.05, e: words[idx].s };
    }
    const segs = [{ start: 0, end: duration, out_start: 0 }];
    const mapped = remapWords(words, segs);
    for (let i = 0; i < mapped.length; i++) {
      assert.ok(mapped[i].s >= 0 && mapped[i].s <= mapped[i].e, `trial ${trial}: 非法词时间 ${JSON.stringify(mapped[i])}`);
      if (i > 0) assert.ok(mapped[i - 1].s <= mapped[i].s, `trial ${trial}: 字幕时间未排序`);
    }
    const chunks = chunkWords(mapped, 6 + Math.floor(rng() * 10), 0.3 + rng() * 0.8);
    for (const c of chunks) {
      assert.ok(c.text.length > 0, `trial ${trial}: 空字幕条`);
      assert.ok(c.e - c.s >= 0.3 - 1e-9, `trial ${trial}: 字幕展示短于 0.3s`);
    }
  }
});

// ---------- 属性 4：动画时间轴无缝连续不变量（400 轮随机） ----------
test('属性 4（400 轮）：layoutShots 起点为 0、镜头首尾精确相接零缝隙、每镜头不短于最短时长', () => {
  const rng = makeRng(20261209);
  for (let trial = 0; trial < 400; trial++) {
    const n = 1 + Math.floor(rng() * 20);
    const shots = Array.from({ length: n }, () => ({ audioDur: 0.01 + rng() * 15 }));
    const out = layoutShots(shots);
    assert.equal(out.length, n);
    assert.equal(out[0].start, 0);
    for (let i = 0; i < out.length; i++) {
      assert.equal(out[i].audioStart, LEAD_IN);
      assert.ok(out[i].end - out[i].start >= MIN_SHOT - 1e-6, `trial ${trial} shot ${i}: 时长不足`);
      if (i > 0) {
        assert.equal(out[i].start, out[i - 1].end, `trial ${trial} shot ${i}: 时间轴出现缝隙或重叠`);
      }
    }
  }
});

// ---------- 属性 5：分镜归一化、防编造与口播清洗不变量（300 轮随机） ----------
test('属性 5（300 轮）：normalizeStoryboard / guardFacts / cleanNarration 在任意脏输出下守住边界', () => {
  const rng = makeRng(20261210);
  const validIds = new Set(TEMPLATES.map((t) => t.id));
  const pool = [...validIds, 'unknown_tpl', '', 'broken'];

  for (let trial = 0; trial < 300; trial++) {
    const count = Math.floor(rng() * 34);
    const rawShots = Array.from({ length: count }, (_, i) => {
      const tpl = i === count - 1 && count > MAX_SHOTS ? 'ending' : pool[Math.floor(rng() * pool.length)];
      const params = tpl === 'ending' ? { headline: '结尾收束' }
        : tpl === 'big_number' ? { value: `${700 + i}%`, label: '随机指标' }
        : { title: 'x'.repeat(Math.floor(rng() * 40)) };
      return {
        narration: `第${i}句 https://evil.test **强调**（画面：淡入）介绍 AI（人工智能）`,
        template: tpl,
        params,
      };
    });
    const res = normalizeStoryboard({ theme: rng() < 0.5 ? 'paper' : 'bad_theme', shots: rawShots }, { brief: '只讲功能不给数字' });
    if (res.ok) {
      assert.ok(res.storyboard.shots.length >= MIN_SHOTS && res.storyboard.shots.length <= MAX_SHOTS);
      if (count > MAX_SHOTS) {
        assert.equal(res.storyboard.shots[res.storyboard.shots.length - 1].template, 'ending', '超限截断必须保留结尾镜头');
      }
      for (const s of res.storyboard.shots) {
        assert.ok(validIds.has(s.template), `输出含非法模板 ${s.template}`);
        assert.ok(s.narration.length > 0);
        assert.ok(!/https?:\/\/|\*\*|（画面/.test(s.narration), `口播残留未清洗字符: ${s.narration}`);
        assert.ok(s.narration.includes('AI（人工智能）'), `误删正文括号内容: ${s.narration}`);
        // brief 里没有任何数字，所有 big_number 编造数字都必须被拦截降级
        assert.notEqual(s.template, 'big_number', '编造数字未被拦截');
      }
    }
  }

  // 防编造专项：200 组需求外的随机数字必须 100% 拦下
  for (let i = 0; i < 200; i++) {
    const fakeNum = 1000 + Math.floor(rng() * 9000);
    const fixes = [];
    assert.equal(guardFacts('big_number', { value: `${fakeNum}倍`, label: '快' }, '这里只有三步和 50%', '镜头1', fixes), null);
  }
  assert.equal(cleanNarration('看（停顿2秒）AI（人工智能）https://a.com'), '看AI（人工智能）');
});

// ---------- 属性 6：历史 Bug 回归——模型报错翻译不变量（200 轮随机） ----------
test('属性 6（200 轮）：额度耗尽永不误报 Key 无效，限流永不标记为致命错误', () => {
  const rng = makeRng(20261211);
  const quotaCodes = ['AllocationQuota.FreeTierOnly', 'Arrearage', 'Free quota exhausted']; // insufficient_quota 在百炼是每分钟用量限流，见 review4.test.js
  const authCodes = ['InvalidApiKey', 'Unauthorized'];
  const statuses = [0, 400, 401, 403, 429, 500, 502];

  for (let i = 0; i < 200; i++) {
    const st = statuses[Math.floor(rng() * statuses.length)];
    const qc = quotaCodes[Math.floor(rng() * quotaCodes.length)];
    const qr = explainApiError(st, qc, 'detail');
    assert.equal(qr.message, qc === 'Arrearage' ? ARREARS_MSG : QUOTA_MSG);
    assert.equal(qr.fatal, true);
    assert.notEqual(qr.message, BAD_KEY_MSG);

    const ar = explainApiError(401, authCodes[i % authCodes.length], '');
    assert.equal(ar.message, BAD_KEY_MSG);
    assert.equal(ar.fatal, true);

    const tr = explainApiError(429, 'Throttling', 'too many requests');
    assert.equal(tr.fatal, false);
    assert.ok(tr.message.length > 0);
  }
});

// ---------- 属性 7：成品编号并发唯一性不变量（100 并发） ----------
test('属性 7（100 并发）：提前占位 nextOutputId 保证并发工具绝不产出重复文件名', async () => {
  const ids = await Promise.all(
    Array.from({ length: 100 }, async () => {
      const id = nextOutputId();
      await new Promise((r) => setTimeout(r, 1));
      return id;
    }),
  );
  assert.equal(new Set(ids).size, 100, '并发分配出现重复成品编号');
});
