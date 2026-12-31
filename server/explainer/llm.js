// 直接调 OpenAI 兼容接口（写稿、补参数、质检用）：超时、有限重试、记录 token 和费用。
import { resolveModel } from '../agent.js';
import { explainApiError, errorFields } from '../apiErrors.js';
import { providerName } from '../providerOptions.js';
import { settle } from './cost.js';
import { sleep, throwIfStopped, withTaskSignal } from '../task.js';

// 官方牌价（元 / 百万 token；百炼忙时价，2026-10-15 抄自百炼价格页）。没列的模型费用记为 null
const PRICES = {
  'bailian:deepseek-v4.1-flash': { in: 2, out: 8 },
  'bailian:deepseek-v4-flash-0731': { in: 3, out: 9 },
  'ark:deepseek-v4-flash-260425': { in: 1, out: 2 },
};

export function priceOf(spec, usage) {
  const p = PRICES[spec];
  if (!p || !usage) return null;
  return ((usage.prompt_tokens || 0) * p.in + (usage.completion_tokens || 0) * p.out) / 1e6;
}

/**
 * chat({ messages, model?, json?, temperature?, timeoutMs?, retries? })
 * 返回 { text, usage, cost, model, ms }
 */
export async function chat({ messages, model, json = false, temperature = 0.5, timeoutMs = 90_000, retries = 1, signal: given }) {
  settle();
  const signal = withTaskSignal(given);
  const ep = model ? resolveModel(model) : resolveModel();
  const body = { model: ep.model, messages, temperature };
  if (json) body.response_format = { type: 'json_object' };
  // 百炼上的 DeepSeek / 千问默认开"思考"，写稿和质检用不上，关掉能快好几倍
  if (ep.spec.startsWith('bailian:')) body.enable_thinking = false;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${ep.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ep.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const { code, message } = errorFields(await res.json().catch(() => null));
        const e = explainApiError(res.status, code, message, providerName(ep.spec));
        throw Object.assign(new Error(e.message), { fatal: e.fatal });
      }
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content || '';
      return { text, usage: data.usage || null, cost: priceOf(ep.spec, data.usage), model: ep.spec, ms: Date.now() - t0 };
    } catch (err) {
      throwIfStopped();
      lastErr = err.name === 'TimeoutError' ? new Error('模型响应超时') : err instanceof TypeError ? new Error('连不上模型服务，请检查网络') : err;
      if (err.fatal || signal?.aborted) break;
      if (attempt < retries) await sleep(1500 * (attempt + 1), signal);
    }
  }
  throw lastErr;
}
