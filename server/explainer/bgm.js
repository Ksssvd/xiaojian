// 动画背景音乐：4 首本地无版权轻音乐循环铺底，按人声包络自动压低避让（人声绝不失真，零联网、零费用）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ffmpegPath } from '../media.js';
import { readWav, writeWav } from './sfx.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bgm');
const RATE = 48000;
const PEAK = 0.96;
const UNDER_VOICE_DB = -21; // 有人说话时压低到人声以下 21 dB，清楚又不抢戏
const IN_PAUSE_DB = -14;    // 停顿间隙柔和抬起
const STANDALONE_DB = -15;  // 纯无旁白视频时的默认音乐响度
const db = (x) => 10 ** (x / 20);

export const BGM_OPTIONS = {
  auto: '自动配乐',
  warm: '温暖轻快',
  tech: '科技极简',
  corporate: '清爽商务',
  upbeat: '活力种草',
  off: '不要配乐',
};

export const THEME_BGM = {
  paper: 'warm',
  night: 'tech',
  clean: 'corporate',
  pop: 'upbeat',
};

/** 配乐、音效没加上时跟用户说的话；都加上了返回空串 */
export const soundNote = (p) => {
  const miss = [p.bgm_failed && '配乐', p.sfx_failed && '音效'].filter(Boolean).join('和');
  return miss ? `${miss}这次没能加上，其他内容都正常，可以再试一次。` : '';
};

export function resolveBgmTrack(bgm, theme = 'paper') {
  if (!bgm || bgm === 'off') return null;
  if (bgm === 'auto') return THEME_BGM[theme] || 'warm';
  return ['warm', 'tech', 'corporate', 'upbeat'].includes(bgm) ? bgm : null;
}

const cache = new Map();
/** 解码一首内置 m4a 为 48kHz 双声道 PCM 并缓存在内存里，避免重复调用 ffmpeg */
export function loadBgmPcm(track) {
  if (cache.has(track)) return cache.get(track);
  const file = path.join(DIR, `${track}.m4a`);
  if (!fs.existsSync(file)) throw new Error(`找不到配乐文件：${track}.m4a`);
  // 安装包里这些文件打包在一起，外部程序打不开：读出来再喂给它
  const raw = execFileSync(ffmpegPath(), [
    '-v', 'error', '-i', 'pipe:0', '-ar', String(RATE), '-ac', '2', '-f', 's16le', '-',
  ], { input: fs.readFileSync(file), maxBuffer: 1 << 26 });
  const samples = new Int16Array(Math.floor(raw.length / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = raw.readInt16LE(i * 2);
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) sumSq += (samples[i] / 32768) ** 2;
  const loud = Math.sqrt(sumSq / Math.max(1, samples.length)) || 0.1;
  const entry = { samples, loud };
  cache.set(track, entry);
  return entry;
}

const WIN = Math.round(RATE * 0.05); // 50ms 一格

/** 把背景音乐混进已有配音（直接改 pcm）：平滑闪避人声 + 首尾淡入淡出 + 不削波 */
export function mixBgmPcm(pcm, { samples: bgm, loud: bgmLoud }) {
  if (!pcm.length || !bgm.length) return false;
  const frames = Math.floor(pcm.length / 2);
  const bgmFrames = Math.floor(bgm.length / 2);

  // 计算每 50ms 人声响度及说话基准响度
  const env = [];
  for (let i = 0; i < pcm.length; i += WIN * 2) {
    let sum = 0;
    const end = Math.min(pcm.length, i + WIN * 2);
    for (let k = i; k < end; k++) sum += (pcm[k] / 32768) ** 2;
    env.push(Math.sqrt(sum / Math.max(1, end - i)));
  }
  const spoken = env.filter((x) => x > 0.01).sort((a, b) => a - b);
  const voiceLevel = spoken.length ? spoken[Math.floor(spoken.length * 0.6)] : 0.1;

  const gainTalk = (voiceLevel * db(UNDER_VOICE_DB)) / bgmLoud;
  const gainPause = (voiceLevel * db(IN_PAUSE_DB)) / bgmLoud;

  const fadeInFrames = Math.min(Math.round(RATE * 0.8), Math.floor(frames * 0.25));
  const fadeOutFrames = Math.min(Math.round(RATE * 1.4), Math.floor(frames * 0.35));
  // 平滑包络系数：压低快（约 180ms）、抬起慢（约 420ms），听起来顺滑不“呼吸抽动”
  const atkAlpha = 1 - Math.exp(-1 / (RATE * 0.18));
  const relAlpha = 1 - Math.exp(-1 / (RATE * 0.42));

  let smoothGain = gainPause;
  for (let f = 0; f < frames; f++) {
    const winIdx = Math.min(env.length - 1, Math.floor(f / WIN));
    const talking = env[winIdx] > voiceLevel * 0.25
      || (winIdx > 0 && env[winIdx - 1] > voiceLevel * 0.25)
      || (winIdx + 1 < env.length && env[winIdx + 1] > voiceLevel * 0.25);
    const target = talking ? gainTalk : gainPause;
    smoothGain += (target - smoothGain) * (target < smoothGain ? atkAlpha : relAlpha);

    let g = smoothGain;
    if (f < fadeInFrames) g *= f / Math.max(1, fadeInFrames);
    if (f > frames - fadeOutFrames) g *= (frames - f) / Math.max(1, fadeOutFrames);

    const bi = (f % bgmFrames) * 2;
    const vi = f * 2;
    for (let ch = 0; ch < 2; ch++) {
      const v = pcm[vi + ch] / 32768;
      let b = (bgm[bi + ch] / 32768) * g;
      const sum = v + b;
      if (Math.abs(sum) > PEAK) {
        const room = Math.max(0, PEAK - Math.abs(v));
        b = Math.sign(b) * Math.min(Math.abs(b), room);
      }
      pcm[vi + ch] = Math.max(-32768, Math.min(32767, Math.round((v + b) * 32768)));
    }
  }
  return true;
}

/** 给已有配音轨叠加背景音乐 → 新音轨；失败时退回原音轨，绝不阻塞出片 */
export function addBgm(audioPath, { bgm = 'off', theme = 'paper' } = {}, outPath) {
  const track = resolveBgmTrack(bgm, theme);
  if (!track) return { path: audioPath, track: null };
  try {
    const pcm = readWav(audioPath);
    const ok = mixBgmPcm(pcm, loadBgmPcm(track));
    if (!ok) return { path: audioPath, track: null, failed: true };
    writeWav(outPath, pcm);
    return { path: outPath, track };
  } catch (err) {
    console.error('加背景音乐失败，改用原音轨:', err.message);
    return { path: audioPath, track: null, failed: true };
  }
}

/** 为无旁白的纯动效成片（如实验模式代码成片）单独生成指定时长的背景音乐 wav */
export function renderStandaloneBgm(bgm, theme, durationSec, outPath) {
  const track = resolveBgmTrack(bgm, theme);
  if (!track) return null;
  try {
    const { samples: bgmSamples, loud } = loadBgmPcm(track);
    const frames = Math.max(RATE, Math.round(durationSec * RATE));
    const bgmFrames = Math.floor(bgmSamples.length / 2);
    const out = new Int16Array(frames * 2);
    const baseGain = db(STANDALONE_DB) / Math.max(loud, 0.05);
    const fadeIn = Math.min(Math.round(RATE * 0.6), Math.floor(frames * 0.2));
    const fadeOut = Math.min(Math.round(RATE * 1.4), Math.floor(frames * 0.35));
    for (let f = 0; f < frames; f++) {
      let g = baseGain;
      if (f < fadeIn) g *= f / Math.max(1, fadeIn);
      if (f > frames - fadeOut) g *= (frames - f) / Math.max(1, fadeOut);
      const bi = (f % bgmFrames) * 2;
      out[f * 2] = Math.max(-32768, Math.min(32767, Math.round(bgmSamples[bi] * g)));
      out[f * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(bgmSamples[bi + 1] * g)));
    }
    writeWav(outPath, out);
    return { path: outPath, track };
  } catch (err) {
    console.error('生成独立背景音乐失败:', err.message);
    return { path: null, track: null, failed: true };
  }
}
