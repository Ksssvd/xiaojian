// 音量测量（本地 ffmpeg，不花钱）：判断"没识别出字"的停顿里到底有没有声音
import { spawn } from 'node:child_process';
import { ffmpegPath, fromStart, soundOf } from './media.js';
import { gapRange } from '../web/edl.js';

export const FRAME = 0.05; // 每 50 毫秒量一次
const RATE = 8000;

/** 整条素材的音量曲线：每 50ms 一个分贝值。边读边算，长视频也不占内存 */
export async function loudnessEnvelope(mediaPath) {
  const { map } = await soundOf(mediaPath);
  if (!map) return [];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), ['-v', 'error', '-i', mediaPath, '-map', map, '-ac', '1', '-ar', String(RATE), '-af', fromStart(RATE), '-f', 's16le', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const size = RATE * FRAME;
    const out = [];
    let sum = 0;
    let n = 0;
    let odd = null;
    let err = '';
    child.stdout.on('data', (chunk) => {
      let buf = chunk;
      if (odd) { buf = Buffer.concat([odd, chunk]); odd = null; }
      if (buf.length % 2) { odd = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
      for (let i = 0; i < buf.length; i += 2) {
        const x = buf.readInt16LE(i) / 32768;
        sum += x * x;
        if (++n === size) { out.push(toDb(sum / n)); sum = 0; n = 0; }
      }
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`测量音量失败: ${err.slice(-200)}`))));
  });
}

const toDb = (power) => Math.round((power > 1e-10 ? 10 * Math.log10(power) : -100) * 10) / 10;

/**
 * 找出"没识别出字、但其实有声音"的停顿，分两种：
 *   speech  有声部分累计半秒以上，可能是漏识别的话 → 自动剪辑不许删
 *   blip    只有短促一声（多半是"嗯"、咳嗽）→ 交给用户决定
 * 判断线：比本片说话音量低 12 分贝，同时至少比背景噪声高 6 分贝（持续的环境声不算说话）。
 */
export function findLoudGaps(words, envelope, duration, { minGap = 0.3, margin = 12, noiseMargin = 6, minRun = 0.15, speechLen = 0.5 } = {}) {
  const found = { speech: [], blip: [] };
  if (!words.length || !envelope.length) return found;
  const pick = (list, p) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * p)];
  const spoken = [];
  for (const w of words) for (let k = Math.ceil(w.s / FRAME); k < Math.floor(w.e / FRAME); k++) if (envelope[k] !== undefined) spoken.push(envelope[k]);
  if (!spoken.length) return found;
  const speech = pick(spoken, 0.5);
  // 背景噪声线封顶在"说话音量 -6"，避免整片都在说话时把轻声说的话当噪声
  const threshold = Math.max(-50, speech - margin, Math.min(speech - 6, pick(envelope, 0.1) + noiseMargin));
  for (let i = -1; i < words.length; i++) {
    const g = gapRange(words, i, duration);
    if (g.end - g.start < minGap) continue;
    // 停顿两头各让出 0.1 秒：识别出的字时间常略早收尾，那是尾音，不算
    let run = 0;
    let total = 0;
    for (let k = Math.ceil((g.start + 0.1) / FRAME); k <= Math.floor((g.end - 0.1) / FRAME); k++) {
      if (k < Math.floor((g.end - 0.1) / FRAME) && envelope[k] > threshold) { run += FRAME; continue; }
      if (run >= minRun - 1e-6) total += run;
      run = 0;
    }
    if (total >= speechLen - 1e-6) found.speech.push(i);
    else if (total > 0) found.blip.push(i);
  }
  return found;
}

const STEP = 320; // 16k 采样下的 20 毫秒
/**
 * 转写把"二〇一七年"写成"2017年"时，数字的起点常标晚零点几秒，压停顿会吃掉开头的字。
 * 停顿紧挨着数字的那一截如果一直有声音，就把数字的起点挪到声音真正开始的地方。pcm：16k 单声道 16 位
 */
export function fixNumberStarts(words, pcm) {
  const total = Math.floor(pcm.length / 2 / STEP);
  const level = (k) => {
    let sum = 0;
    for (let i = k * STEP; i < (k + 1) * STEP; i++) { const x = pcm.readInt16LE(i * 2) / 32768; sum += x * x; }
    return toDb(sum / STEP);
  };
  const late = words.flatMap((w, i) => (i && /^\d/.test(w.w) && w.s - words[i - 1].e > 0.2 ? [i] : []));
  if (!late.length) return words;
  const spoken = [];
  for (const w of words) for (let k = Math.ceil(w.s * 50); k < Math.min(total, Math.floor(w.e * 50)); k += 3) spoken.push(level(k));
  spoken.sort((a, b) => a - b);
  const line = spoken[Math.floor(spoken.length / 2)] - 12;
  return words.map((w, i) => {
    if (!late.includes(i)) return w;
    const from = Math.ceil(words[i - 1].e * 50);
    let start = Math.min(total, Math.floor(w.s * 50));
    // 字与字之间会有一下很轻的，连着 0.1 秒都没声音才算停顿到头了
    for (let k = start - 1, quiet = 0; k >= from && quiet < 5; k--) {
      if (level(k) > line) { start = k; quiet = 0; } else quiet++;
    }
    const s = Math.round(start * 20) / 1000;
    return s < w.s - 0.04 ? { ...w, s } : w;
  });
}
