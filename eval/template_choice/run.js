// Jev vs DeepSeek："这句口播配哪个动画模板"对比评测（命中率 + 耗时 + 费用）
// 用法：TYPESAFE_API_KEY=... node eval/template_choice/run.js
// 两边看到的信息完全一样：话题 + 这句口播 + 19 个模板的名字和用途（不含需要图片的 image_focus）。
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMPLATES } from '../../web/explainer/catalog.js';
import { chat } from '../../server/explainer/llm.js';
import { CASES } from './cases.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OPTIONS = TEMPLATES.filter((t) => t.id !== 'image_focus');
const USD_TO_CNY = 7.1; // 近似汇率，仅用于把 Jev 的美元价换算成人民币做比较
const JEV_PRICE_USD_PER_M = 0.042; // 输入 token 单价，输出免费（TypeSafe 文档 Models 页）
const DEEPSEEK = process.env.EVAL_LLM || 'bailian:deepseek-v4.1-flash';

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k], k);
    }
  }));
  return out;
}

async function askDeepSeek(c) {
  const t0 = Date.now();
  const r = await chat({
    model: DEEPSEEK,
    temperature: 0,
    timeoutMs: 60_000,
    messages: [
      { role: 'system', content: '你为短视频的每一句口播选一个动画画面模板。只输出模板 id，不要任何其他文字。' },
      { role: 'user', content: `视频话题：${c.topic}\n这一句口播：${c.narration}\n\n可选模板：\n${OPTIONS.map((t) => `${t.id}：${t.name}，${t.use}`).join('\n')}` },
    ],
  });
  const id = OPTIONS.map((t) => t.id).find((x) => r.text.includes(x)) || null;
  return { choice: id, raw: r.text.trim().slice(0, 40), ms: Date.now() - t0, inTok: r.usage?.prompt_tokens || 0, outTok: r.usage?.completion_tokens || 0, cost: r.cost || 0 };
}

async function askJev(c) {
  const t0 = Date.now();
  const res = await fetch('https://api.typesafe.ai/v1/systemone', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'jev-latest',
      state: { video_topic: c.topic, narration_line: c.narration },
      questions: {
        template: {
          type: 'choice',
          instructions: '这是一条短视频里的一句口播（`narration_line`）。为这一句配动画画面，下面哪个画面模板最合适？',
          criteria: Object.fromEntries(OPTIONS.map((t) => [t.id, `${t.name}：${t.use}`])),
        },
      },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Jev ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const a = data.answers.template;
  const inTok = data.usage?.input_tokens || 0;
  return { choice: a.choice, confidence: a.confidence, ms: Date.now() - t0, inTok, outTok: data.usage?.output_tokens || 0, cost: (inTok / 1e6) * JEV_PRICE_USD_PER_M * USD_TO_CNY, model: data.model };
}

function score(rows, key) {
  const hitGold = rows.filter((r) => r[key]?.choice === r.gold).length;
  const hitOk = rows.filter((r) => r[key]?.choice === r.gold || r.ok.includes(r[key]?.choice)).length;
  const ms = rows.map((r) => r[key]?.ms || 0).sort((a, b) => a - b);
  const cost = rows.reduce((n, r) => n + (r[key]?.cost || 0), 0);
  return {
    strict: hitGold / rows.length,
    lenient: hitOk / rows.length,
    p50ms: ms[Math.floor(ms.length / 2)],
    avgMs: Math.round(ms.reduce((a, b) => a + b, 0) / ms.length),
    costPer1000: (cost / rows.length) * 1000,
    errors: rows.filter((r) => r[key]?.error).length,
  };
}

const rows = CASES.map((c) => ({ ...c }));
const jev = await pool(rows, 4, (c) => askJev(c).catch((e) => ({ error: e.message })));
const ds = await pool(rows, 4, (c) => askDeepSeek(c).catch((e) => ({ error: e.message })));
rows.forEach((r, i) => Object.assign(r, { jev: jev[i], deepseek: ds[i] }));

const summary = { jev: score(rows, 'jev'), deepseek: score(rows, 'deepseek'), cases: rows.length, deepseekModel: DEEPSEEK, jevModel: rows.find((r) => r.jev?.model)?.jev.model };
// Jev 自带"把握"：只采信把握高的回答时，覆盖多少、准不准
for (const th of [0.3, 0.5, 0.7]) {
  const sure = rows.filter((r) => (r.jev?.confidence ?? 0) >= th);
  summary[`jev_conf_${th}`] = { coverage: sure.length / rows.length, lenient: sure.length ? sure.filter((r) => r.jev.choice === r.gold || r.ok.includes(r.jev.choice)).length / sure.length : null };
}
fs.writeFileSync(path.join(HERE, 'results.json'), JSON.stringify({ summary, rows }, null, 1));
console.log(JSON.stringify(summary, null, 1));
console.log('\n分歧明细（任一方没选中可接受答案）：');
for (const r of rows) {
  const okJ = r.jev?.choice === r.gold || r.ok.includes(r.jev?.choice);
  const okD = r.deepseek?.choice === r.gold || r.ok.includes(r.deepseek?.choice);
  if (!okJ || !okD) console.log(`${okJ ? '✓' : '✗'}Jev=${r.jev?.choice}(${(r.jev?.confidence ?? 0).toFixed(2)}) ${okD ? '✓' : '✗'}DS=${r.deepseek?.choice} | 标注=${r.gold} | ${r.narration}`);
}
