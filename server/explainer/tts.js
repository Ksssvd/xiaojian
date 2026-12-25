// 配音：百炼 qwen3-tts-flash 预设音色，按镜头逐句合成，用 ffprobe 测真实时长（画面跟着真实时长走）。
import fs from 'node:fs';
import { probe } from '../media.js';
import { explainApiError, errorFields } from '../apiErrors.js';
import { sleep, throwIfStopped, withTaskSignal } from '../task.js';

const TTS_URL = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
const TTS_MODEL = () => process.env.TTS_MODEL || 'qwen3-tts-flash';
export const VOICES = { female: 'Cherry', male: 'Ethan' };
const PRICE_PER_10K_CHARS = 0.8; // 元 / 万字符（百炼价格页 2026-10-15）

/** 去掉不适合念的符号；emoji 和 markdown 符号会被念出来或报错 */
export function ttsText(text) {
  return String(text || '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[*#`>_~|]/g, '')
    .trim();
}

export function ttsCost(chars) {
  return (chars / 10000) * PRICE_PER_10K_CHARS;
}

async function once(text, voice, outPath, signal) {
  const res = await fetch(TTS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.DASHSCOPE_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: TTS_MODEL(), input: { text, voice, language_type: 'Chinese' } }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
  });
  const data = await res.json().catch(() => ({}));
  const url = data.output?.audio?.url;
  if (!res.ok || !url) {
    const { code, message } = errorFields(data);
    const e = explainApiError(res.status, code, message);
    throw Object.assign(new Error(`配音失败：${e.message}`), { fatal: e.fatal });
  }
  const audio = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000) });
  if (!audio.ok) throw new Error(`下载配音失败（${audio.status}）`);
  const tmp = `${outPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, Buffer.from(await audio.arrayBuffer()));
  if (signal?.aborted) {
    fs.rmSync(tmp, { force: true });
    throw Object.assign(new Error('配音任务已取消'), { fatal: true });
  }
  fs.renameSync(tmp, outPath);
}

/** 合成一句，返回 { duration, chars }；失败重试 2 次 */
export async function synthesize(text, outPath, { voice = VOICES.female, signal } = {}) {
  if (!process.env.DASHSCOPE_API_KEY) throw Object.assign(new Error('配音需要阿里百炼 API Key，请在「设置」里填写'), { fatal: true });
  const clean = ttsText(text);
  if (!clean) throw new Error('这一句没有可以念的文字');
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await once(clean, voice, outPath, signal);
      const info = await probe(outPath);
      if (!(info.duration > 0.2)) throw new Error('配音音频为空');
      return { duration: info.duration, chars: [...clean].length };
    } catch (err) {
      lastErr = err.name === 'TimeoutError' ? new Error('配音服务超时') : err instanceof TypeError ? new Error('连不上配音服务，请检查网络') : err;
      if (err.fatal || signal?.aborted) break;
      if (attempt < 2) await sleep(1500 * (attempt + 1), signal);
    }
  }
  throw lastErr;
}

/** 并发合成多句（最多 3 句同时），任一句失败立即取消同批剩余任务并等所有写入结束后再抛出 */
export async function synthesizeAll(items, { voice, signal: given, onEach } = {}) {
  const signal = withTaskSignal(given);
  const results = new Array(items.length);
  const ctrl = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  let next = 0;
  let done = 0;
  let firstErr = null;
  async function worker() {
    while (next < items.length && !firstErr && !combinedSignal.aborted) {
      const i = next++;
      try {
        results[i] = await synthesize(items[i].text, items[i].outPath, { voice, signal: combinedSignal });
        onEach?.(++done, items.length);
      } catch (err) {
        if (!firstErr) {
          firstErr = err;
          ctrl.abort();
        }
        return;
      }
    }
  }
  await Promise.allSettled(Array.from({ length: Math.min(3, items.length) }, worker));
  throwIfStopped();
  if (firstErr) throw firstErr;
  if (combinedSignal.aborted) throw Object.assign(new Error('配音任务已取消'), { fatal: true });
  return results;
}
