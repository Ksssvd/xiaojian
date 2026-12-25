// 剪切底座测试：用 ffmpeg 合成素材真剪，量成片的声画时间（不调用模型）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojian-media-'));
const { cutAndConcat, planFrames, probe, ffmpegPath, ffprobePath } = await import('../server/media.js');
const ff = (args) => {
  const r = spawnSync(ffmpegPath(), ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, r.stderr?.toString());
  return r.stdout;
};
const streamDur = (f, sel) => Number(spawnSync(ffprobePath(), ['-v', 'error', '-select_streams', sel, '-show_entries', 'stream=duration', '-of', 'csv=p=0', f]).stdout.toString().trim().split('\n')[0]);

// 每秒开头闪白 0.1 秒，同时响一声
const src = path.join(TMP, 'flash.mp4');
ff(['-f', 'lavfi', '-i', 'color=black:s=160x90:r=30:d=62', '-f', 'lavfi', '-i', 'aevalsrc=if(lt(mod(t\\,1)\\,0.1)\\,0.8*sin(2*PI*1000*t)\\,0):s=48000:d=62',
  '-vf', "drawbox=c=white:t=fill:enable='lt(mod(t,1),0.0999)'", '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-c:a', 'aac', src]);

function flashes(f) {
  const raw = ff(['-i', f, '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-']);
  const out = [];
  for (let i = 0; i < raw.length; i++) if (raw[i] > 128 && (i === 0 || raw[i - 1] <= 128)) out.push(i / 30);
  return out;
}
function beeps(f) {
  const raw = ff(['-i', f, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-']);
  const out = [];
  let quiet = 999;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (Math.abs(raw.readInt16LE(i)) > 4000) { if (quiet > 800) out.push(i / 2 / 8000); quiet = 0; } else quiet++;
  }
  return out;
}

test('剪 60 段：总时长、画面、声音和字幕用的起点误差都不超过 1 帧', async () => {
  // 每段时长都不是整数帧，旧做法会逐段累积误差
  const segs = Array.from({ length: 60 }, (_, i) => ({ path: src, start: i + 0.9, end: i + 1.41 + (i % 7) * 0.011, hasAudio: true }));
  const out = path.join(TMP, 'cut60.mp4');
  const plan = await cutAndConcat(segs, { width: 160, height: 90, fps: 30 }, out, path.join(TMP, 't1'));
  const total = plan.at(-1).out_start + plan.at(-1).frames / 30;
  const info = await probe(out);
  assert.ok(Math.abs(info.duration - total) <= 0.034, `${info.duration} vs ${total}`);
  assert.ok(Math.abs(streamDur(out, 'v:0') - streamDur(out, 'a:0')) <= 0.034);
  const f = flashes(out);
  const b = beeps(out);
  assert.equal(f.length, 60);
  assert.equal(b.length, 60);
  plan.forEach((p, i) => {
    const want = p.out_start + 0.1; // 闪光在每段开始后 0.1 秒
    assert.ok(Math.abs(f[i] - want) <= 0.0345, `第 ${i} 段画面差 ${f[i] - want}`);
    assert.ok(Math.abs(b[i] - want) <= 0.0345, `第 ${i} 段声音差 ${b[i] - want}`);
  });
  assert.ok(!fs.existsSync(path.join(TMP, 't1')), '中间文件应清掉');
});

test('planFrames：帧数向上取整，采样点总数和画面总长一致（含 29.97 帧）', () => {
  for (const fps of [24, 25, 29.97, 30, 59.94]) {
    const segs = Array.from({ length: 200 }, (_, i) => ({ start: 0, end: 0.2 + i * 0.0137 }));
    const plan = planFrames(segs, fps);
    const frames = plan.reduce((n, p) => n + p.frames, 0);
    const samples = plan.reduce((n, p) => n + p.samples, 0);
    assert.ok(Math.abs(samples / 48000 - frames / fps) < 1e-4);
    plan.forEach((p, i) => assert.ok(p.frames / fps >= segs[i].end - 0.001, '不能比片段短'));
  }
});

test('竖拍旋转标记：90/270 度交换宽高，0/180 度不变，成片方向正确', async () => {
  for (const [deg, w, h] of [[0, 160, 90], [90, 90, 160], [180, 160, 90], [270, 90, 160]]) {
    const f = path.join(TMP, `rot${deg}.mp4`);
    ff(['-display_rotation', String(deg), '-i', src, '-t', '2', '-c', 'copy', f]);
    const info = await probe(f);
    assert.deepEqual([info.width, info.height], [w, h], `${deg} 度`);
    const out = path.join(TMP, `rot${deg}_cut.mp4`);
    await cutAndConcat([{ path: f, start: 0, end: 0.5, hasAudio: true }], info, out, path.join(TMP, `r${deg}`));
    const o = await probe(out);
    assert.deepEqual([o.width, o.height], [w, h]);
  }
});

test('无声素材、有声无声混剪、片段超出素材结尾都能出片；纯音频给出明确提示', async () => {
  const mute = path.join(TMP, 'mute.mp4');
  ff(['-i', src, '-t', '3', '-an', '-c', 'copy', mute]);
  const t = { width: 160, height: 90, fps: 30 };
  const a = path.join(TMP, 'a.mp4');
  await cutAndConcat([{ path: mute, start: 0, end: 1, hasAudio: false }, { path: src, start: 5, end: 6, hasAudio: true }, { path: mute, start: 2.5, end: 3.2, hasAudio: false }], t, a, path.join(TMP, 'm1'));
  const info = await probe(a);
  assert.equal(info.hasAudio, true);
  assert.ok(Math.abs(info.duration - 2.7) < 0.05, String(info.duration));
  const b = path.join(TMP, 'b.mp4');
  await cutAndConcat([{ path: mute, start: 0, end: 1, hasAudio: false }], t, b, path.join(TMP, 'm2'));
  assert.equal((await probe(b)).hasAudio, false);
  await assert.rejects(cutAndConcat([{ path: src, start: 0, end: 1, hasAudio: true }], { width: 0, height: 0, fps: 30 }, b, path.join(TMP, 'm3')), /只有声音/);
});
