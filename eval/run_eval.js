// 模型评测执行器：沙盘环境（真提示词 + 真工具 schema + 假执行），记录模型决策并打分
// 用法: node eval/run_eval.js [--models m1,m2] [--samples S1,S2]
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Agent, AgentTemplateRegistry, ToolRegistry, SandboxFactory, JSONStore,
} from '@shareai-lab/kode-sdk';
import { SYSTEM_PROMPT } from '../server/agent.js';
import { openAIProviderFactory } from '../server/providerOptions.js';
import { createClipTools, packTranscript, detectionNotes } from '../server/tools.js';
import { editDoc } from '../server/cleanup.js';
import { compileEdl, edlDuration, emptyDoc } from '../web/edl.js';
import { COLOR_PRESETS } from '../server/media.js';
import { SOURCES, SAMPLES } from './fixtures.js';
import { scoreRun } from './score.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS_DIR = path.join(ROOT, 'eval', '.runs');

const DEFAULT_MODELS = [
  'deepseek-ai/DeepSeek-V3.2',
  'moonshotai/Kimi-K2.7-Code',
  'Qwen/Qwen3.5-397B-A17B',
  'Qwen/Qwen3.6-35B-A3B',
];

const argv = process.argv.slice(2);
const argOf = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const MODELS = (argOf('--models') || DEFAULT_MODELS.join(',')).split(',');
const SAMPLE_IDS = argOf('--samples')?.split(',');
const OUT_FILE = argOf('--out') || 'eval/results.json';
const RUN_TIMEOUT_MS = 240_000;

// 官方牌价（元/百万token，非缓存后付费；2026-07-19 抄自两家官网价格页）
const PRICES = {
  'bailian:deepseek-v4.1-flash': { in: 2, out: 8 },
  'ark:deepseek-v4-flash-260425': { in: 1, out: 2 },
  'ark:deepseek-v4-pro-260425': { in: 12, out: 24 },
  'ark:doubao-seed-2-1-turbo-260628': { in: 3, out: 15 },
  'ark:doubao-seed-2-1-pro-260628': { in: 6, out: 30 },
  'deepseek-ai/DeepSeek-V4-Flash': { in: 1, out: 2 },
  'deepseek-ai/DeepSeek-V4-Pro': { in: 12, out: 24 },
  'deepseek-ai/DeepSeek-V3.2': { in: 4, out: 6 },
  'moonshotai/Kimi-K2.7-Code': { in: 6.5, out: 27 },
};

// 模型串支持供应商前缀：默认硅基流动；"ark:<模型ID>" 走火山引擎方舟
function resolveModel(spec) {
  if (spec.startsWith('bailian:')) {
    return {
      model: spec.slice(8),
      apiKey: process.env.DASHSCOPE_API_KEY,
      baseUrl: process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    };
  }
  if (spec.startsWith('ark:')) {
    return {
      model: spec.slice(4),
      apiKey: process.env.ARK_API_KEY,
      baseUrl: process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3',
    };
  }
  return {
    model: spec,
    apiKey: process.env.SILICONFLOW_API_KEY,
    baseUrl: process.env.SILICONFLOW_BASE_URL || 'https://api.siliconflow.cn/v1',
  };
}

// ---------- 沙盘工具：真 schema（来自线上 createClipTools）+ 假 exec ----------
function buildMockTools(ctx) {
  const mockExec = {
    list_media: async () =>
      Object.values(ctx.sources).map((s) => ({
        id: s.id, kind: 'source', name: s.name, duration: s.fixture.duration,
        width: s.width, height: s.height, hasAudio: true, status: 'ready',
        transcript: `${s.fixture.words.length} 词`,
      })).concat([...ctx.artifacts.values()].map((a) => ({ id: a.id, kind: 'output', duration: a.duration, status: 'ready' }))),

    read_transcript: async (args) => {
      const ids = args.source_id ? [args.source_id] : Object.keys(ctx.sources);
      return ids.map((id) => {
        const s = ctx.sources[id];
        if (!s) throw new Error(`找不到视频 ${id}，可用的有: ${Object.keys(ctx.sources).join(', ')}`);
        const src = { id: s.id, name: s.name, duration: s.fixture.duration, language: 'zh', words: s.fixture.words };
        return packTranscript(src) + detectionNotes(src, { speech: [], blip: [] });
      }).join('\n\n');
    },

    // 用线上同一套换算；把结果片段记下来，评分器按"保留了哪些片段"打分
    trim_speech: async (args, _ctx, rec) => {
      const s = ctx.sources[args.source_id];
      if (!s) throw new Error(`找不到视频 ${args.source_id}，可用的有: ${Object.keys(ctx.sources).join(', ')}`);
      const { words, duration } = s.fixture;
      ctx.docs ||= {};
      const ids = (list) => (list || []).map((id) => ({ id: String(id).replace(/^.*:|[[\]\s]/g, '') }));
      const { doc, warnings } = editDoc(ctx.docs[s.id] || emptyDoc(), words, duration, { speech: [], blip: [] }, {
        clean: args.clean === true, maxPause: args.pause_over ?? args.max_pause, keepPauses: args.keep_pauses, pace: args.pace,
        cut: [...ids(args.cut_ids), ...(args.cut || [])], restore: [...ids(args.restore_ids), ...(args.restore || [])],
      });
      ctx.docs[s.id] = doc;
      const segs = compileEdl(words, doc, duration);
      rec.segments = segs.map((x) => ({ source_id: s.id, ...x }));
      const id = `v${++ctx.outCount}`;
      ctx.artifacts.set(id, { id, duration: Math.round(edlDuration(segs) * 100) / 100 });
      const cut = new Set(doc.cutWords);
      return { video_id: id, duration: ctx.artifacts.get(id).duration, duration_before: duration, removed: words.filter((_, i) => cut.has(i)).map((w) => `${w.s}–${w.e}「${w.w}」`).join('；') || '没有删掉任何内容', warnings };
    },

    cut_and_concat: async (args) => {
      const segs = args.segments;
      if (!Array.isArray(segs) || !segs.length) throw new Error('segments 不能为空');
      let dur = 0;
      for (const s of segs) {
        const src = ctx.sources[s.source_id];
        if (!src) throw new Error(`找不到视频 ${s.source_id}，可用的有: ${Object.keys(ctx.sources).join(', ')}`);
        const start = Math.max(0, Number(s.start));
        const end = Math.min(Number(s.end), src.fixture.duration);
        if (!(end > start)) throw new Error(`非法片段 ${s.source_id} [${s.start}, ${s.end}]（素材时长 ${src.fixture.duration}s）`);
        if (end - start < 0.15) throw new Error(`片段太短 ${s.source_id} [${start}, ${end}]，至少 0.15s`);
        dur += end - start;
      }
      const id = `v${++ctx.outCount}`;
      ctx.artifacts.set(id, { id, duration: Math.round(dur * 100) / 100 });
      return { video_id: id, duration: Math.round(dur * 100) / 100, segments: segs.length, url: `/files/edit/${id}.mp4` };
    },

    burn_subtitles: async (args) => {
      requireVideo(ctx, args.video_id);
      const id = `v${++ctx.outCount}`;
      ctx.artifacts.set(id, { id, duration: durationOf(ctx, args.video_id) });
      return { video_id: id, subtitle_chunks: 14, url: `/files/edit/${id}.mp4` };
    },

    color_grade: async (args) => {
      requireVideo(ctx, args.video_id);
      const presetKey = args.preset || 'warm_cinematic';
      const vf = args.custom_filter || COLOR_PRESETS[presetKey];
      if (!vf) throw new Error(`未知预设 "${args.preset}"，可用: ${Object.keys(COLOR_PRESETS).join(', ')}`);
      const id = `v${++ctx.outCount}`;
      ctx.artifacts.set(id, { id, duration: durationOf(ctx, args.video_id) });
      return { video_id: id, filter: vf, url: `/files/edit/${id}.mp4` };
    },

    add_visuals: async (args) => {
      requireVideo(ctx, args.video_id);
      const id = `v${++ctx.outCount}`;
      ctx.artifacts.set(id, { id, duration: durationOf(ctx, args.video_id) });
      return { video_id: id, duration: durationOf(ctx, args.video_id), theme: args.theme || 'clean', cards: [{ index: 1, template: 'keyword', layout: 'pip', title: '重点', spoken: '…', start: 3, end: 6 }], keywords: [] };
    },
    edit_visual: async (args) => {
      requireVideo(ctx, args.video_id);
      const id = `v${++ctx.outCount}`;
      ctx.artifacts.set(id, { id, duration: durationOf(ctx, args.video_id) });
      return { video_id: id, duration: durationOf(ctx, args.video_id), cards: [] };
    },

    set_final: async (args) => {
      requireVideo(ctx, args.video_id);
      ctx.final = args.video_id;
      return { ok: true, url: '/files/edit/final.mp4', duration: durationOf(ctx, args.video_id) };
    },
  };

  return createClipTools().map((tool) => ({
    ...tool,
    async exec(args, toolCtx) {
      const rec = { name: tool.name, args };
      ctx.calls.push(rec);
      try {
        rec.result = await mockExec[tool.name](args, toolCtx, rec);
        return rec.result;
      } catch (err) {
        rec.error = err.message;
        throw err;
      }
    },
  }));
}

function requireVideo(ctx, id) {
  if (!ctx.sources[id] && !ctx.artifacts.has(id)) {
    throw new Error(`找不到视频 ${id}，可用的有: ${[...Object.keys(ctx.sources), ...ctx.artifacts.keys()].join(', ')}`);
  }
}
function durationOf(ctx, id) {
  return ctx.sources[id]?.fixture.duration ?? ctx.artifacts.get(id)?.duration ?? 0;
}

// ---------- 单次评测运行 ----------
async function runOne(model, sample, runIdx) {
  const ctx = {
    sources: Object.fromEntries(sample.sources.map((id) => [id, SOURCES[id]])),
    artifacts: new Map(), calls: [], outCount: 0, final: null,
  };
  const tools = buildMockTools(ctx);
  const templates = new AgentTemplateRegistry();
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t.name, () => t);
  templates.register({ id: 'clip-editor', systemPrompt: SYSTEM_PROMPT, tools: tools.map((t) => t.name), runtime: {} });

  const storeDir = path.join(RUNS_DIR, `${model.replace(/[^\w.-]/g, '_')}_${sample.id}_${runIdx}`);
  const agent = await Agent.create(
    {
      templateId: 'clip-editor',
      sandbox: { kind: 'local', workDir: storeDir, enforceBoundary: false },
      modelConfig: {
        provider: 'openai', ...resolveModel(model),
        maxTokens: 4096, temperature: 0.3,
      },
    },
    {
      store: new JSONStore(path.join(storeDir, '.store')),
      templateRegistry: templates, toolRegistry: registry, sandboxFactory: new SandboxFactory(),
      modelFactory: openAIProviderFactory(model),
    }
  );
  agent.on('permission_required', async (e) => e.respond('allow'));

  const run = { text: '', textBeforeFirstTool: null, calls: ctx.calls, error: null, tokensIn: 0, tokensOut: 0 };
  const started = Date.now();

  const finished = new Promise((resolve) => {
    const timer = setTimeout(() => { run.error = `超时 ${RUN_TIMEOUT_MS / 1000}s`; resolve(); }, RUN_TIMEOUT_MS);
    (async () => {
      try {
        for await (const env of agent.subscribe(['progress', 'monitor'])) {
          const ev = env.event;
          if (ev.type === 'text_chunk') run.text += ev.delta;
          if (ev.type === 'token_usage') { run.tokensIn += ev.inputTokens || 0; run.tokensOut += ev.outputTokens || 0; }
          if (ev.type === 'tool:start' && run.textBeforeFirstTool === null) run.textBeforeFirstTool = run.text.trim();
          if (ev.channel === 'monitor' && ev.type === 'error' && ev.severity === 'error' && ev.phase !== 'tool') {
            run.error = ev.message || 'model error'; clearTimeout(timer); resolve(); return;
          }
          if (ev.channel === 'progress' && ev.type === 'done') { clearTimeout(timer); resolve(); return; }
        }
      } catch (err) { run.error = err.message; clearTimeout(timer); resolve(); }
    })();
  });

  await agent.send(sample.instruction);
  await finished;
  run.ms = Date.now() - started;
  run.final = ctx.final;
  return run;
}

// ---------- 主流程 ----------
async function main() {
  for (const m of MODELS) if (!resolveModel(m).apiKey) throw new Error(`缺少 ${m} 的 API Key`);
  fs.rmSync(RUNS_DIR, { recursive: true, force: true });
  const samples = SAMPLE_IDS ? SAMPLES.filter((s) => SAMPLE_IDS.includes(s.id)) : SAMPLES;
  const results = {};

  for (const model of MODELS) {
    console.log(`\n===== ${model} =====`);
    results[model] = { samples: {} };
    // 每次 2 个样本并行，控制速率
    for (let i = 0; i < samples.length; i += 2) {
      const batch = samples.slice(i, i + 2);
      await Promise.all(batch.map(async (sample) => {
        try {
          const run = await runOne(model, sample, i);
          const sc = run.error ? { total: 0, notes: [`运行失败: ${run.error}`] } : scoreRun(sample, SOURCES, run);
          const price = PRICES[model];
          const cost = price ? run.tokensIn / 1e6 * price.in + run.tokensOut / 1e6 * price.out : null;
          results[model].samples[sample.id] = {
            score: sc, ms: run.ms, tokensIn: run.tokensIn, tokensOut: run.tokensOut,
            cost: cost !== null ? Math.round(cost * 10000) / 10000 : null,
            toolCalls: run.calls.map(({ name, args, error }) => ({ name, args, error })),
            text: run.text.slice(0, 2000), error: run.error,
          };
          console.log(`  ${sample.id} ${sample.name}: ${sc.total}/100${run.error ? `（${run.error}）` : ''} | ${run.tokensIn}+${run.tokensOut}tok${cost !== null ? ` ≈¥${cost.toFixed(4)}` : ''} ${sc.notes?.length ? '| ' + sc.notes.join('；') : ''}`);
        } catch (err) {
          results[model].samples[sample.id] = { score: { total: 0, notes: [err.message] }, error: err.message };
          console.log(`  ${sample.id} 异常: ${err.message.slice(0, 120)}`);
        }
      }));
    }
    const runs = Object.values(results[model].samples);
    const scores = runs.map((s) => s.score.total);
    results[model].avg = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length * 10) / 10;
    results[model].avgMs = Math.round(runs.reduce((a, s) => a + (s.ms || 0), 0) / scores.length);
    const costs = runs.map((s) => s.cost).filter((c) => c !== null && c !== undefined);
    results[model].avgCost = costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) / costs.length * 10000) / 10000 : null;
    console.log(`  平均分: ${results[model].avg} | 平均耗时: ${(results[model].avgMs / 1000).toFixed(0)}s | 单任务成本: ${results[model].avgCost !== null ? '¥' + results[model].avgCost.toFixed(4) : '无价格数据'}`);
  }

  const out = path.resolve(ROOT, OUT_FILE);
  fs.writeFileSync(out, JSON.stringify(results, null, 1));
  console.log(`\n结果已写入 ${out}`);
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
