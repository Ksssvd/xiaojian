// 剪辑途中单独问模型一句（不带对话、不带工具），和主对话用同一个模型、同一套重试和「停止」。
import { resolveModel } from './agent.js';
import { extraBodyFor, openAIProviderFactory } from './providerOptions.js';
import { currentTask } from './task.js';
import { WORKSPACE } from './state.js';
import { addCost, settle } from './explainer/cost.js';
import { priceOf } from './explainer/llm.js';

const WAIT_MS = 30_000; // 问不到就算了，不能让用户干等

/** 要另外花钱：答完就记进数据文件夹的 cost.json；以前的账还没补记上就先不问 */
export async function askModel(system, user) {
  settle();
  const { spec, model, apiKey, baseUrl } = resolveModel();
  const stop = currentTask()?.ctrl.signal;
  const late = AbortSignal.timeout(WAIT_MS);
  const signal = stop ? AbortSignal.any([stop, late]) : late;
  const provider = openAIProviderFactory(spec, process.env, { getSignal: () => signal, retryWait: [1000], extraBody: { ...extraBodyFor(spec), temperature: 0 } })({ apiKey, model, baseUrl });
  let text = '';
  let usage = null;
  for await (const ev of provider.stream([{ role: 'user', content: [{ type: 'text', text: user }] }], { system })) {
    if (ev.delta?.type === 'text_delta') text += ev.delta.text;
    if (ev.usage) usage = { prompt_tokens: ev.usage.input_tokens, completion_tokens: ev.usage.output_tokens };
  }
  addCost(WORKSPACE, {}, 'llm', priceOf(spec, usage)); // 点了停止也先记账
  if (signal.aborted) throw signal.reason;
  return text;
}
