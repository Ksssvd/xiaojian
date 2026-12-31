// 配音：百炼 qwen-audio-3.1-tts-flash 系统音色，按镜头逐句合成，用 ffprobe 测真实时长（画面跟着真实时长走）。
import fs from 'node:fs';
import { ffmpegPath, probe, run } from '../media.js';
import { explainApiError, errorFields } from '../apiErrors.js';
import { diskError, settle } from './cost.js';
import { sleep, throwIfStopped, untilStopped, withTaskSignal } from '../task.js';

const TTS_URL = 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer';
const TTS_MODEL = 'qwen-audio-3.1-tts-flash';
// 女声「龙安欢」；男声「龙安洋」（阳光大男孩，音高和语速最接近以前的男声）。音色和模型绑定，换模型要一起换
export const VOICES = { female: 'longanhuan_v3.1', male: 'longanyang_v3.1' };
const PRICE = { in: 1.5, out: 12 }; // 元 / 百万 token（百炼价格页 2026-12-28）
const START_GAP_MS = 400; // 每分钟限 180 次，实测 1 秒内连发几次就会被拒：两次请求至少错开这么久

/** 这一句是哪个模型、哪个音色念的。换过模型的旧配音靠它认出来，同一条片子不混用两种声音 */
export const voiceStamp = (voice) => `${TTS_MODEL}/${VOICES[voice] || VOICES.female}`;

// 成对的 $ 里是公式：里面有运算符，或第二个 $ 紧跟在字母、数字、括号后面，或它后面不是数字。都不符合就是另一个金额（$10，现价 $ 8）
const FORMULA = /\$([^$\n\p{Script=Han}]*[=+^\\×÷<>][^$\n\p{Script=Han}]*)\$|\$([^$\n]*[\w)}\]](?<!US))\$|\$([^$\n]+)\$(?!\s*\d)/gu;
// 金额：前面不是字母或运算符，数字后面也不接字母、运算符、区间。拿不准的不加“美元”
const DOLLARS = /(?<![A-Za-z=+\-*/^×÷<>]\s*)(?:(?<![A-Za-z])US)?\$\s?(\d[\d,]*(?:\.\d+)?(?:\s?[万亿]+)?)(?!\s*(?:[\dA-Za-z=+*^×÷<>%$\\_万亿]|[.,]\d|\/(?!\p{Script=Han})|[-−–~～]\s*\$?[\dA-Za-z]))/gu;

/** 去掉不适合念的符号；emoji 和 markdown 符号会被念出来或报错。方括号会被当成语气指令，成对的 $ 会被当成公式 */
export function ttsText(text) {
  return String(text || '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(FORMULA, (_, a, b, c) => a ?? b ?? c)
    .replace(DOLLARS, '$1美元')
    .replace(/[[\]]/g, ' ')
    .replace(/[*#`>_~|$]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** usage：接口返回的用量。输入文字和输出声音都按 token 计费 */
export function ttsCost(usage) {
  return ((usage?.input_tokens || 0) * PRICE.in + (usage?.output_tokens || 0) * PRICE.out) / 1e6;
}

const urls = new Map(); // 合成好、还没下载完的声音：存到哪 → 下载地址
const pending = new Map(); // 发出去还没返回的合成请求：存到哪 → { request, saved }。文件名里带着音色和文字，同一个文件就是同一句
let line = Promise.resolve();
let lastStart = 0;
/** 排队，离上一次真正发出去满 START_GAP_MS 才轮到。按实际时间算：电脑忙时上一个发晚了，下一个也跟着往后，不会挤在一起被限流 */
function waitTurn(signal) {
  const turn = line.then(async () => {
    throwIfStopped(signal);
    const wait = lastStart + START_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait, signal);
    lastStart = Date.now();
  });
  line = turn.catch(() => {});
  return untilStopped(turn, signal);
}

const failed = (message, extra) => Object.assign(new Error(message), extra);
/** 写本地文件：出错换成大白话，不许重试 */
const onDisk = (fn) => { try { return fn(); } catch (err) { throw err.fatal ? err : diskError(err); } };
/** 清理用不着的文件：删不掉就留着，不能盖住真正的报错，也不能把做成的事变成失败 */
const drop = (...files) => { for (const f of files) try { fs.rmSync(f, { force: true }); } catch { /* 留着不碍事 */ } };
const toUser = (err) => (err.name === 'TimeoutError' ? new Error('配音服务超时') : err instanceof TypeError ? new Error('连不上配音服务，请检查网络') : err);

/** 发一次合成请求，返回 { url, cost }；扣了钱却没给地址时返回 { cost, error } */
async function create(text, voice) {
  const res = await fetch(TTS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.DASHSCOPE_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: TTS_MODEL, input: { text, voice, format: 'wav', sample_rate: 24000 } }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json().catch(() => ({}));
  const url = data.output?.audio?.url;
  const cost = ttsCost(data.usage);
  if (res.ok && url) return { url, cost };
  const { code, message } = errorFields(data);
  const e = explainApiError(res.status, code, message);
  const error = failed(`配音失败：${e.message}${e.needsModel ? `（模型名：${TTS_MODEL}）` : ''}`, { fatal: e.fatal, throttled: res.status === 429 });
  if (res.ok && cost) return { cost, error };
  throw error;
}

/** 收到合成结果后在本地要做的事：记账、存下载地址。各做各的，一样没成不影响另一样；最先出的错抛出去 */
function save({ url, cost, error }, outPath, onCost) {
  if (url) urls.set(outPath, url); // 先记在内存里，写不进硬盘时，腾出空间再试也能接着用
  const errors = [];
  const attempt = (fn) => { try { onDisk(fn); } catch (err) { errors.push(err); } };
  attempt(() => onCost(cost));
  // 写完整了才换成正式的名字，不会留下半截地址
  if (url) attempt(() => { fs.writeFileSync(`${outPath}.url.tmp`, url); fs.renameSync(`${outPath}.url.tmp`, `${outPath}.url`); });
  if (errors.length || error) throw errors[0] || error;
  return url;
}

/**
 * 合成，返回下载地址。没成功时重试 2 次，被限流时多等一会儿、最多重试 4 次。
 * 重试只看请求本身（request）；请求成了就离开重试，之后的本地处理（saved）不管出什么错都直接抛出，不会再花钱。
 * 请求发出去就可能扣钱，所以点了停止也不掐断：它在后台收完、记好账；这时又要同一句，就等那一个，不另发
 */
async function make(text, outPath, { voice, signal, onCost }) {
  let job;
  for (let attempt = 0; ; attempt++) {
    if (!pending.has(outPath)) {
      await waitTurn(signal);
      settle();
    }
    if (urls.has(outPath)) return urls.get(outPath); // 等的时候别处已经合成好了
    job = pending.get(outPath);
    if (!job) {
      const request = create(text, voice);
      job = { request, saved: request.then((made) => save(made, outPath, onCost)).finally(() => pending.delete(outPath)) };
      job.saved.catch(() => {}); // 点了停止就没人等它了
      pending.set(outPath, job);
    }
    try {
      await untilStopped(job.request, signal);
      break;
    } catch (err) {
      if (err.fatal || signal?.aborted || attempt >= (err.throttled ? 4 : 2)) throw toUser(err);
      await sleep((err.throttled ? 4000 : 1500) * (attempt + 1), signal);
    }
  }
  return job.saved;
}

/** 下载合成好的声音；没下来只重试下载。expired：地址失效了，只能重新合成 */
async function download(url, outPath, signal) {
  const tmp = `${outPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    let sound;
    for (let attempt = 0; !sound; attempt++) {
      try {
        const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000) });
        if (!res.ok) throw failed(`下载配音失败（${res.status}）`, { expired: [403, 404, 410].includes(res.status) });
        sound = Buffer.from(await res.arrayBuffer());
      } catch (err) {
        if (err.expired || signal?.aborted || attempt >= 3) throw toUser(err);
        await sleep(500 * 2 ** attempt, signal);
      }
    }
    onDisk(() => fs.writeFileSync(tmp, sound));
    // 每句末尾自带约 0.2 秒静音，剪到只剩 0.05 秒：句间停顿由时间轴统一留，字幕也按真正说完的时间收
    await run(ffmpegPath(), ['-y', '-v', 'error', '-i', tmp, '-af', 'areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.05,areverse', '-c:a', 'pcm_s16le', '-f', 'wav', `${tmp}2`]);
    if (signal?.aborted) throw failed('配音任务已取消', { fatal: true });
    onDisk(() => fs.renameSync(`${tmp}2`, outPath));
  } finally {
    drop(tmp, `${tmp}2`);
  }
  const { duration } = await probe(outPath);
  if (!(duration > 0.2)) throw failed('配音音频为空', { expired: true });
  return duration;
}

/**
 * 合成一句，返回 { duration }。onCost(元)：合成一成功就调用，之后下载失败、点停止都已经记上。
 * 下载地址先存在旁边（24 小时内有效）：这次没下来，下次接着下，不重新花钱；地址失效才重新合成，只补一次
 */
export async function synthesize(text, outPath, { voice = VOICES.female, signal, onCost = () => {} } = {}) {
  if (!process.env.DASHSCOPE_API_KEY) throw failed('配音需要阿里百炼 API Key，请在「设置」里填写', { fatal: true });
  const clean = ttsText(text);
  if (!clean) throw new Error('这一句没有可以念的文字');
  const address = `${outPath}.url`;
  const forget = () => { urls.delete(outPath); drop(address); };
  for (let again = false; ; again = true) {
    const url = urls.get(outPath) || (fs.existsSync(address) && fs.readFileSync(address, 'utf-8')) || await make(clean, outPath, { voice, signal, onCost });
    try {
      const duration = await download(url, outPath, signal);
      forget();
      return { duration };
    } catch (err) {
      if (!err.expired) throw err;
      forget();
      if (again) throw err;
    }
  }
}

/** 并发合成多句（最多 3 句同时），任一句失败立即取消同批剩余任务并等所有写入结束后再抛出 */
export async function synthesizeAll(items, { voice, signal: given, onEach, onCost } = {}) {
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
        results[i] = await synthesize(items[i].text, items[i].outPath, { voice, signal: combinedSignal, onCost });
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
