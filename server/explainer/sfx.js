// 动画音效：按 cues.js 的动作时刻，把 sfx/ 里的短音效混进配音。全部在本机算，不花钱、不联网。
// 人声永远不动；音效按人声的响度定音量，叠加后会过载的地方只压低音效。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planCues } from '../../web/explainer/cues.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sfx');
const RATE = 48000;
export const SFX_LEVELS = { auto: '正常', subtle: '轻一点', off: '关闭' };
const PEAK = 0.95;
const UNDER_VOICE_DB = -11; // 说话时音效比人声低多少
const IN_PAUSE_DB = -6;     // 没人说话的间隙里可以稍大一点
const SUBTLE_DB = -5;

const db = (x) => 10 ** (x / 20);

/** 读 48kHz 双声道 16 位 wav 的采样；格式不对就报错 */
export function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') throw new Error(`不是 wav 文件：${path.basename(file)}`);
  let off = 12;
  let fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') fmt = { channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    if (id === 'data') {
      if (!fmt || fmt.channels !== 2 || fmt.rate !== RATE || fmt.bits !== 16) throw new Error(`音频格式不对：${path.basename(file)}`);
      const end = Math.min(buf.length, body + size);
      const n = Math.floor((end - body) / 4) * 2;
      const out = new Int16Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(body + i * 2);
      return out;
    }
    off = body + size + (size % 2);
  }
  throw new Error(`wav 文件不完整：${path.basename(file)}`);
}

export function writeWav(file, samples) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(samples[i], i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22); head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 4, 28); head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1'); head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, data]));
}

let bank = null;
/** 音效库：{ 名字: { samples, peakAt(秒), loud(短时响度 0~1) } }；某个文件读不了就跳过它 */
export function sfxBank() {
  if (bank) return bank;
  bank = {};
  const meta = JSON.parse(fs.readFileSync(path.join(DIR, 'sfx.json'), 'utf-8'));
  for (const [name, m] of Object.entries(meta)) {
    try {
      bank[name] = { samples: readWav(path.join(DIR, `${name}.wav`)), peakAt: m.peak_at, loud: m.loud };
    } catch (err) {
      console.error('音效文件读取失败:', err.message);
    }
  }
  return bank;
}

const WIN = RATE * 0.05; // 50 毫秒一格
/** 人声每 50ms 的响度，和整体说话响度（中位数，忽略静音） */
function voiceLevels(pcm) {
  const env = [];
  for (let i = 0; i < pcm.length; i += WIN * 2) {
    let sum = 0;
    const end = Math.min(pcm.length, i + WIN * 2);
    for (let k = i; k < end; k++) sum += (pcm[k] / 32768) ** 2;
    env.push(Math.sqrt(sum / Math.max(1, end - i)));
  }
  const spoken = env.filter((x) => x > 0.01).sort((a, b) => a - b);
  return { env, level: spoken.length ? spoken[Math.floor(spoken.length * 0.6)] : 0.1 };
}

/**
 * 混音（直接改 pcm）。cues: [{ t, name }]。返回真正放上去的音效数。
 * 音效的最响点对准动作时刻；超出片长的部分截掉；离结尾不足 50 毫秒的不放。
 */
export function mixCues(pcm, cues, { level = 'auto', sounds = sfxBank() } = {}) {
  const { env, level: voice } = voiceLevels(pcm);
  const clean = Int16Array.from(pcm);
  const add = new Float32Array(pcm.length);
  let placed = 0;
  for (const c of cues) {
    const s = sounds[c.name];
    if (!s) continue;
    const startFrame = Math.round((c.t - s.peakAt) * RATE);
    const skip = Math.max(0, -startFrame) * 2; // 开头不够长就从中间开始放
    const at = Math.max(0, startFrame) * 2;
    const n = Math.min(s.samples.length - skip, pcm.length - at);
    if (n < RATE * 0.05 * 2) continue;
    const from = Math.floor(at / 2 / WIN);
    const to = Math.floor((at + n) / 2 / WIN);
    const talking = env.slice(from, to + 1).some((x) => x > voice * 0.35);
    let gain = (voice * db(talking ? UNDER_VOICE_DB : IN_PAUSE_DB) * (level === 'subtle' ? db(SUBTLE_DB) : 1)) / s.loud;
    // 会过载就压低这一个音效，绝不动人声
    for (let k = 0; k < n; k++) {
      const x = s.samples[skip + k] / 32768;
      if (!x) continue;
      const room = PEAK - Math.sign(x) * (clean[at + k] / 32768 + add[at + k]);
      if (gain * Math.abs(x) > room) gain = Math.max(0, room / Math.abs(x));
    }
    // 从中间截断的地方做 5 毫秒淡入淡出，避免"哒"一声
    const fade = RATE * 0.005 * 2;
    const cutTail = n < s.samples.length - skip;
    for (let k = 0; k < n; k++) {
      let g = gain;
      if (skip && k < fade) g *= k / fade;
      if (cutTail && n - k < fade) g *= (n - k) / fade;
      add[at + k] += (s.samples[skip + k] / 32768) * g;
    }
    placed++;
  }
  for (let k = 0; k < pcm.length; k++) if (add[k]) pcm[k] = Math.max(-32768, Math.min(32767, Math.round(clean[k] + add[k] * 32768)));
  return placed;
}

/** 配音轨 + 音效 → 新音轨。音效是锦上添花：出任何问题都退回纯配音，不让整条片子失败 */
export function addSfx(narrationPath, shots, level, outPath) {
  if (!level || level === 'off') return { path: narrationPath, count: 0 };
  try {
    const pcm = readWav(narrationPath);
    const count = mixCues(pcm, planCues(shots, level), { level });
    if (!count) return { path: narrationPath, count: 0 };
    writeWav(outPath, pcm);
    return { path: outPath, count };
  } catch (err) {
    console.error('加音效失败，改用纯配音:', err.message);
    return { path: narrationPath, count: 0, failed: true };
  }
}
