// 开发用：把挑好的音效 wav 统一成 48kHz 双声道、统一响度，写进 server/explainer/sfx/，并生成 sfx.json（最响点时刻、响度）。
// 用法：node scripts/build-sfx.mjs <原始 wav 目录>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ffmpegPath } from '../server/media.js';
import { readWav, writeWav } from '../server/explainer/sfx.js';

const NAMES = ['whoosh', 'whoosh_soft', 'slide', 'pop', 'tick', 'click', 'shutter', 'hit', 'impact', 'glint', 'success', 'logo'];
const TARGET = 0.1; // 最响 50ms 的均方根（约 -20 分贝）
const src = process.argv[2];
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'explainer', 'sfx');
const meta = {};
for (const name of NAMES) {
  const file = path.join(out, `${name}.wav`);
  execFileSync(ffmpegPath(), ['-y', '-v', 'error', '-i', path.join(src, `${name}.wav`), '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', '-map_metadata', '-1', '-fflags', '+bitexact', file]);
  const pcm = readWav(file);
  // 低频听感弱，量响度前先滤掉 150Hz 以下，免得闷响的音效被定得太大
  const hp = new Float32Array(pcm.length);
  const a = Math.exp((-2 * Math.PI * 150) / 48000);
  for (let i = 2; i < pcm.length; i++) hp[i] = a * (hp[i - 2] + (pcm[i] - pcm[i - 2]) / 32768);
  const win = 2400 * 2;
  let loud = 0;
  let at = 0;
  for (let i = 0; i < pcm.length; i += 240 * 2) {
    let sum = 0;
    for (let k = i; k < Math.min(pcm.length, i + win); k++) sum += hp[k] ** 2;
    const r = Math.sqrt(sum / win);
    if (r > loud) { loud = r; at = i; }
  }
  let peak = 0;
  let peakIdx = 0;
  for (let i = 0; i < pcm.length; i++) if (Math.abs(pcm[i]) > peak) { peak = Math.abs(pcm[i]); peakIdx = i; }
  const gain = Math.min(TARGET / loud, (0.8 * 32768) / peak);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(pcm[i] * gain);
  writeWav(file, pcm);
  // 冲击类对准峰值；风声类（whoosh/slide）对准最响的那一小段中点
  const peakAt = /whoosh|slide/.test(name) ? (at / 2 + 1200) / 48000 : peakIdx / 2 / 48000;
  meta[name] = { peak_at: Math.round(peakAt * 1000) / 1000, loud: Math.round(loud * gain * 10000) / 10000 };
}
fs.writeFileSync(path.join(out, 'sfx.json'), JSON.stringify(meta, null, 1));
console.log(meta);
