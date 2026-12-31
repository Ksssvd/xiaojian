// 词级转写，结果缓存为 JSON：{ language, duration, provider, words: [{ w, s, e }] }
// 默认走阿里百炼云端（fun-asr-realtime，只上传抽出的音频）；没配百炼 Key 时退回本地 Whisper（需要 uv，仅源码运行可用）。
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { ROOT, WORKSPACE } from './state.js';
import { ffmpegPath, fromStart, run, soundOf } from './media.js';
import { errorFields, explainApiError } from './apiErrors.js';
import { fixNumberStarts } from './audioLevel.js';

const ASR_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference/';
// 用带日期的版本：和 fun-asr-realtime 是同一个模型，但在百炼控制台是单独一行额度开关（2026-11-02 实测别名仍被拦时它已可用）
const ASR_MODEL = () => process.env.ASR_MODEL || 'fun-asr-realtime-2026-02-28';
const CHUNK_BYTES = 3200; // 100ms 的 16k/16bit 单声道 PCM
const MAX_CLOUD_ASR_SECONDS = 7200; // 云端转写上限 2 小时，防止超长音视频把桌面进程内存耗尽
const MAX_PCM_BYTES = MAX_CLOUD_ASR_SECONDS * 32000;
const MAX_ATTEMPTS = 2;
export const NO_SPEECH_MSG = '这段视频里没听到有人说话。小剪按说话内容来剪，请换一段对着镜头说话的视频（口播）；想做动画讲解视频，直接在下面输入框说"给 XX 做一条 30 秒动画视频"';

// 转写任务串行排队（本地 whisper 吃内存；云端也避免并发撞限流）
let queue = Promise.resolve();

export function transcribe(mediaPath, { onProgress, cacheFile } = {}) {
  const task = queue.then(() => doTranscribe(mediaPath, onProgress, cacheFile || defaultCacheFile(mediaPath)));
  queue = task.catch(() => {});
  return task;
}

/** 所有转写缓存统一存放在不对外公开的 workspace/cache/，避免随上传目录暴露 */
export function defaultCacheFile(mediaPath) {
  const st = fs.statSync(mediaPath);
  const key = crypto.createHash('sha1').update(`${mediaPath}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 16);
  return path.join(WORKSPACE, 'cache', `${key}.words.json`);
}

export function transcribeProvider() {
  if (process.env.TRANSCRIBE_PROVIDER === 'local') return hasUv() ? 'local' : 'none';
  if (process.env.DASHSCOPE_API_KEY) return 'cloud';
  return hasUv() && fs.existsSync(path.join(ROOT, 'py', 'transcribe.py')) ? 'local' : 'none';
}

let uvChecked = null;
function hasUv() {
  if (uvChecked === null) uvChecked = spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0;
  return uvChecked;
}

async function doTranscribe(mediaPath, onProgress, cacheFile) {
  const { map, redo } = await soundOf(mediaPath).catch(() => ({ map: '0:a:0' })); // 文件读不了时让后面抽音频那步来报错
  if (redo) cacheFile = cacheFile.replace(/(\.words)?\.json$/, '.v2$&'); // 旧结果选错了音轨或整体偏早，另存一份重新转写
  if (fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
  // 兼容旧版：如果 uploads 里还留着旧缓存，自动迁移进非公开 cache 目录，避免升级后重复付费转写
  const legacyCache = `${mediaPath}.words.json`;
  if (!redo && mediaPath.startsWith(WORKSPACE + path.sep) && fs.existsSync(legacyCache)) {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    try {
      fs.renameSync(legacyCache, cacheFile);
      return JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
    } catch {
      // 迁移或解析失败则退回重新转写
    }
  }
  const provider = transcribeProvider();
  if (provider === 'none') throw new Error('还没配置转写：请在「设置」里填阿里百炼 API Key');
  const result = provider === 'cloud'
    ? await cloudTranscribe(mediaPath, map, onProgress)
    : await localTranscribe(mediaPath, map, onProgress, cacheFile);
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  const tmp = `${cacheFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(result));
  fs.renameSync(tmp, cacheFile);
  return result;
}

// ---------- 云端：百炼实时识别（WebSocket 推流本地音频，返回带每字时间的句子） ----------

async function cloudTranscribe(mediaPath, map, onProgress) {
  const pcm = await extractPcm(mediaPath, map);
  const duration = pcm.length / 32000;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const sentences = await streamAsr(pcm, onProgress);
      return { language: 'zh', duration, provider: `bailian:${ASR_MODEL()}`, words: fixNumberStarts(sentencesToWords(sentences), pcm) };
    } catch (err) {
      lastErr = err;
      if (err.fatal) break; // Key 错误这类重试也没用
    }
  }
  throw lastErr;
}

const audioArgs = (mediaPath, map) => ['-v', 'error', '-i', mediaPath, '-map', map, '-ac', '1', '-ar', '16000', '-af', fromStart(16000)];

function extractPcm(mediaPath, map) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), [...audioArgs(mediaPath, map), '-f', 's16le', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;
    let err = '';
    child.stdout.on('data', (d) => {
      if (aborted) return;
      totalBytes += d.length;
      if (totalBytes > MAX_PCM_BYTES) {
        aborted = true;
        child.kill('SIGKILL');
        reject(Object.assign(new Error(`音频超过 ${MAX_CLOUD_ASR_SECONDS / 3600} 小时上限，请分段后再导入转写`), { fatal: true }));
        return;
      }
      chunks.push(d);
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { if (!aborted) reject(e); });
    child.on('close', (code) => {
      if (aborted) return;
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`抽取音频失败: ${err.slice(-300)}`));
    });
  });
}

/** 百炼返回的句子 → 统一词表。时间单位毫秒 → 秒；标点并进词里（和原 Whisper 格式一致） */
export function sentencesToWords(sentences) {
  const words = [];
  for (const s of sentences) {
    for (const w of s.words || []) {
      const text = `${w.text || ''}${w.punctuation || ''}`.trim();
      if (!text) continue;
      words.push({ w: text, s: Math.round(w.begin_time) / 1000, e: Math.round(w.end_time) / 1000 });
    }
  }
  return words.sort((a, b) => a.s - b.s);
}

function streamAsr(pcm, onProgress) {
  return new Promise((resolve, reject) => {
    const taskId = crypto.randomUUID().replace(/-/g, '');
    const ws = new WebSocket(ASR_URL, { headers: { Authorization: `bearer ${process.env.DASHSCOPE_API_KEY}` } });
    const sentences = [];
    let settled = false;
    // 推流约 20 倍速；超时按音频时长给足余量
    const timer = setTimeout(() => fail(new Error('转写超时，请稍后重试')), 60_000 + (pcm.length / 32000) * 1000);
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(err);
    };

    ws.on('open', () => ws.send(JSON.stringify({
      header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio', task: 'asr', function: 'recognition', model: ASR_MODEL(),
        parameters: { format: 'pcm', sample_rate: 16000 }, input: {},
      },
    })));
    ws.on('message', async (raw, isBinary) => {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      const event = msg.header?.event;
      if (event === 'task-started') {
        for (let i = 0; i < pcm.length && !settled; i += CHUNK_BYTES) {
          ws.send(pcm.subarray(i, i + CHUNK_BYTES));
          if ((i / CHUNK_BYTES) % 10 === 9) await new Promise((r) => setTimeout(r, 50));
        }
        if (!settled) ws.send(JSON.stringify({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } }));
      } else if (event === 'result-generated') {
        const s = msg.payload?.output?.sentence;
        if (s?.sentence_end) {
          sentences.push(s);
          if (onProgress && s.end_time) onProgress(s.end_time / 1000);
        }
      } else if (event === 'task-finished') {
        settled = true;
        clearTimeout(timer);
        ws.close();
        resolve(sentences);
      } else if (event === 'task-failed') {
        const code = msg.header?.error_code || '';
        // 视频里没人说话（风景、音乐、烟花等）时百炼返回 EmptyAudio：不是故障，重试也没用
        if (/EmptyAudio/i.test(code)) return fail(Object.assign(new Error(NO_SPEECH_MSG), { fatal: true }));
        const e = explainApiError(0, code, msg.header?.error_message || '');
        fail(Object.assign(new Error(`云端转写失败：${e.message}`), { fatal: e.fatal }));
      }
    });
    ws.on('unexpected-response', async (_req, res) => {
      let raw = ''; // 欠费、没额度这类原因写在正文里，只看状态码分不出来
      try { for await (const part of res) if (raw.length < 10_000) raw += part; } catch { /* 正文没收全就只看状态码 */ }
      let data = null;
      try { data = JSON.parse(raw); } catch { /* 不是 JSON */ }
      const { code, message } = errorFields(data);
      const e = explainApiError(res.statusCode, code, message);
      fail(Object.assign(new Error(`连接转写服务失败：${e.message}`), { fatal: e.fatal }));
    });
    ws.on('error', (err) => fail(new Error(`连接转写服务失败: ${err.message}`)));
    ws.on('close', () => fail(new Error('转写服务连接意外断开')));
  });
}

// ---------- 本地：py/transcribe.py（faster-whisper，uv 自管依赖） ----------

async function localTranscribe(mediaPath, map, onProgress, cacheFile) {
  const wav = `${cacheFile}.wav`;
  fs.mkdirSync(path.dirname(wav), { recursive: true });
  await run(ffmpegPath(), ['-y', ...audioArgs(mediaPath, map), wav]);
  return new Promise((resolve, reject) => {
    const outJson = `${cacheFile}.local`;
    const child = spawn('uv', ['run', path.join(ROOT, 'py', 'transcribe.py'), wav, outJson], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let tail = [];
    child.stderr.on('data', (d) => {
      const lines = d.toString().split('\n').filter(Boolean);
      tail = tail.concat(lines).slice(-10);
      for (const line of lines) {
        const m = line.match(/transcribed up to ([\d.]+)s/);
        if (m && onProgress) onProgress(parseFloat(m[1]));
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`转写失败（退出码 ${code}）:\n${tail.join('\n')}`));
      const result = JSON.parse(fs.readFileSync(outJson, 'utf-8'));
      fs.rmSync(outJson, { force: true });
      resolve({ ...result, provider: 'local:whisper' });
    });
  }).finally(() => fs.rmSync(wav, { force: true }));
}
