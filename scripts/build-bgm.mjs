// 生成 4 首完全原创、无版权、可无缝循环的 16 秒轻音乐（48kHz 双声道 AAC m4a），供动画视频铺底配乐。
// 运行：node scripts/build-bgm.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ffmpegPath } from '../server/media.js';
import { writeWav } from '../server/explainer/sfx.js';

const RATE = 48000;
const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'explainer', 'bgm');
fs.mkdirSync(OUT_DIR, { recursive: true });

const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

/** 简单单极低通，让合成音色更柔和不刺耳 */
function lowpass(buf, cutoffHz) {
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / RATE;
  const a = dt / (rc + dt);
  let yL = 0;
  let yR = 0;
  for (let i = 0; i < buf.length; i += 2) {
    yL += a * (buf[i] - yL);
    yR += a * (buf[i + 1] - yR);
    buf[i] = yL;
    buf[i + 1] = yR;
  }
}

/** 叠加一个带柔滑包络和立体声定位的音符（循环环绕，保证首尾无缝衔接） */
function addNote(buf, totalFrames, { startSec, durSec, midi, amp, pan = 0, harmonics = [1, 0.25, 0.08], attack = 0.025, decay = 0.85 }) {
  const f0 = midiToHz(midi);
  const start = Math.floor(startSec * RATE);
  const len = Math.floor(durSec * RATE);
  const atk = Math.max(1, Math.floor(attack * RATE));
  const rel = Math.max(1, Math.floor(Math.min(0.28, durSec * 0.45) * RATE));
  const gL = Math.cos(((pan + 1) * Math.PI) / 4);
  const gR = Math.sin(((pan + 1) * Math.PI) / 4);
  for (let i = 0; i < len; i++) {
    const t = i / RATE;
    let env = 1;
    if (i < atk) env = i / atk;
    else if (i > len - rel) env = (len - i) / rel;
    env *= Math.exp(-t * decay);
    let s = 0;
    for (let h = 0; h < harmonics.length; h++) {
      s += harmonics[h] * Math.sin(2 * Math.PI * f0 * (h + 1) * t);
    }
    const idx = ((start + i) % totalFrames) * 2;
    buf[idx] += s * env * amp * gL;
    buf[idx + 1] += s * env * amp * gR;
  }
}

/** 柔和木鱼/脉冲节拍 */
function addPulse(buf, totalFrames, { startSec, amp, freq = 140, decay = 28 }) {
  const start = Math.floor(startSec * RATE);
  const len = Math.floor(0.14 * RATE);
  for (let i = 0; i < len; i++) {
    const t = i / RATE;
    const env = Math.exp(-t * decay);
    const s = Math.sin(2 * Math.PI * (freq * Math.exp(-t * 8) + 48) * t) * env * amp;
    const idx = ((start + i) % totalFrames) * 2;
    buf[idx] += s;
    buf[idx + 1] += s;
  }
}

function renderTrack({ bpm, bars = 8, chords, arpPattern, bassMode, pulseMode, cutoff, padHarmonics, arpHarmonics }) {
  const beat = 60 / bpm;
  const barSec = beat * 4;
  const dur = barSec * bars;
  const totalFrames = Math.round(dur * RATE);
  const buf = new Float32Array(totalFrames * 2);

  for (let b = 0; b < bars; b++) {
    const chord = chords[b % chords.length];
    const barStart = b * barSec;
    // 温暖和弦铺底（带轻微声像展开）
    chord.forEach((m, k) => {
      addNote(buf, totalFrames, {
        startSec: barStart,
        durSec: barSec * 1.05,
        midi: m,
        amp: 0.085,
        pan: (k - (chord.length - 1) / 2) * 0.28,
        harmonics: padHarmonics,
        attack: 0.22,
        decay: 0.25,
      });
    });
    // 柔和低音根音
    const root = chord[0] - 12;
    if (bassMode === 'half') {
      addNote(buf, totalFrames, { startSec: barStart, durSec: beat * 2.1, midi: root, amp: 0.14, pan: 0, harmonics: [1, 0.2], attack: 0.04, decay: 0.7 });
      addNote(buf, totalFrames, { startSec: barStart + beat * 2, durSec: beat * 2.1, midi: root + 7, amp: 0.1, pan: 0, harmonics: [1, 0.15], attack: 0.04, decay: 0.8 });
    } else if (bassMode === 'pulse') {
      for (let q = 0; q < 4; q++) {
        addNote(buf, totalFrames, { startSec: barStart + q * beat, durSec: beat * 0.85, midi: root, amp: q === 0 ? 0.13 : 0.09, pan: 0, harmonics: [1, 0.3], attack: 0.015, decay: 2.2 });
      }
    } else {
      addNote(buf, totalFrames, { startSec: barStart, durSec: barSec * 0.98, midi: root, amp: 0.13, pan: 0, harmonics: [1, 0.18], attack: 0.08, decay: 0.45 });
    }
    // 分解旋律音型
    for (let step = 0; step < 8; step++) {
      const idx = arpPattern[step];
      if (idx === null || idx === undefined) continue;
      const noteMidi = chord[idx % chord.length] + (idx >= chord.length ? 12 : 0);
      addNote(buf, totalFrames, {
        startSec: barStart + step * (beat / 2),
        durSec: beat * 1.1,
        midi: noteMidi,
        amp: 0.075,
        pan: step % 2 === 0 ? -0.35 : 0.35,
        harmonics: arpHarmonics,
        attack: 0.012,
        decay: 1.9,
      });
    }
    // 轻微律动感（很克制，不抢口播）
    if (pulseMode === 'soft') {
      addPulse(buf, totalFrames, { startSec: barStart, amp: 0.09, freq: 110, decay: 22 });
      addPulse(buf, totalFrames, { startSec: barStart + beat * 2, amp: 0.06, freq: 120, decay: 24 });
    } else if (pulseMode === 'upbeat') {
      for (let q = 0; q < 4; q++) {
        addPulse(buf, totalFrames, { startSec: barStart + q * beat, amp: q % 2 === 0 ? 0.1 : 0.06, freq: q % 2 === 0 ? 115 : 180, decay: 26 });
      }
    }
  }

  lowpass(buf, cutoff);

  // 归一化到统一柔和响度（RMS ≈ 0.11，峰值不超过 0.7）
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    sumSq += buf[i] * buf[i];
    if (Math.abs(buf[i]) > peak) peak = Math.abs(buf[i]);
  }
  const rms = Math.sqrt(sumSq / buf.length) || 0.1;
  const gain = Math.min(0.11 / rms, 0.7 / Math.max(peak, 0.01));
  const pcm = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i++) {
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(buf[i] * gain * 32768)));
  }
  return pcm;
}

const TRACKS = {
  // 温暖轻快（C大调电钢分解，适合 paper 知识/观点）
  warm: {
    bpm: 92, bars: 4,
    chords: [[60, 64, 67, 71], [57, 60, 64, 69], [53, 57, 60, 64], [55, 59, 62, 67]],
    arpPattern: [0, 2, 1, 3, 2, 4, 3, 1],
    bassMode: 'whole', pulseMode: 'none', cutoff: 2200,
    padHarmonics: [1, 0.22, 0.05], arpHarmonics: [1, 0.35, 0.12, 0.04],
  },
  // 科技极简（D小调轻电子脉冲，适合 night 科技/AI）
  tech: {
    bpm: 108, bars: 4,
    chords: [[62, 65, 69, 72], [58, 62, 65, 69], [60, 64, 67, 72], [57, 60, 64, 69]],
    arpPattern: [0, 3, 1, 2, 4, 2, 3, 1],
    bassMode: 'pulse', pulseMode: 'soft', cutoff: 2600,
    padHarmonics: [1, 0.15, 0.08], arpHarmonics: [1, 0.45, 0.18],
  },
  // 清爽商务（G大调明亮钢琴，适合 clean 教程/工具）
  corporate: {
    bpm: 104, bars: 4,
    chords: [[67, 71, 74, 78], [62, 66, 69, 74], [64, 67, 71, 74], [60, 64, 67, 71]],
    arpPattern: [0, 1, 2, 3, 4, 3, 2, 1],
    bassMode: 'half', pulseMode: 'soft', cutoff: 2800,
    padHarmonics: [1, 0.2, 0.06], arpHarmonics: [1, 0.4, 0.15, 0.05],
  },
  // 活力种草（F大调轻快律动，适合 pop 活泼/种草）
  upbeat: {
    bpm: 118, bars: 4,
    chords: [[65, 69, 72, 76], [60, 64, 67, 72], [62, 65, 69, 72], [58, 62, 65, 69]],
    arpPattern: [0, 2, 4, 2, 1, 3, 4, 3],
    bassMode: 'pulse', pulseMode: 'upbeat', cutoff: 3200,
    padHarmonics: [1, 0.28, 0.08], arpHarmonics: [1, 0.5, 0.2, 0.06],
  },
};

for (const [name, cfg] of Object.entries(TRACKS)) {
  const wav = path.join(OUT_DIR, `${name}.tmp.wav`);
  const m4a = path.join(OUT_DIR, `${name}.m4a`);
  writeWav(wav, renderTrack(cfg));
  execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-i', wav, '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', m4a]);
  fs.rmSync(wav, { force: true });
  console.log(`built ${name}.m4a (${Math.round(fs.statSync(m4a).size / 1024)} KB)`);
}

fs.writeFileSync(path.join(OUT_DIR, '来源说明.txt'), '本目录内的 4 首背景音乐均由 scripts/build-bgm.mjs 在本地用纯数学波形原创合成（CC0 无版权），可随应用免费分发与商用。\n');
