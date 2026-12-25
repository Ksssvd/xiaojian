// 成片质检，两层（零额外模型费用、确定性无误报）：
// 1. 确定性检查：时长与时间轴一致、有音轨；
// 2. 版面检查（精确）：渲染器实测每个文字元素有没有出画、被卡片裁切、压到字幕区。
import fs from 'node:fs';
import path from 'node:path';
import { run, ffmpegPath, probe } from '../media.js';
import { inspectLayout } from './render.js';
import { throwIfStopped } from '../task.js';

const LAYOUT_PROBLEMS = { out_of_frame: '文字超出画面', clipped: '文字被卡片裁掉', caption_overlap: '画面文字压到字幕区', out_of_box: '画面文字超出安全区' };

/** 每个镜头取"动画基本停稳"的那一刻（拼关键帧总览图用） */
export function sampleTimes(shots) {
  return shots.map((s) => {
    const dur = s.end - s.start;
    return Math.min(s.start + dur * 0.75, s.end - 0.2);
  });
}

/** 版面双点抽检时刻：动画落位后 + 末帧停留前（防止结尾推近时把字挤出画面） */
export function qaSamplePoints(shots) {
  const out = [];
  shots.forEach((s, i) => {
    const dur = s.end - s.start;
    const t1 = Math.min(s.start + dur * 0.75, s.end - 0.2);
    const t2 = Math.max(s.start + dur * 0.5, s.end - 0.14);
    out.push({ shot: i, time: t1 });
    if (t2 - t1 > 0.08) out.push({ shot: i, time: t2 });
  });
  return out;
}

/** 拼一张每个镜头关键帧的总览图（本地 ffmpeg，零模型费用，方便人工快速抽查） */
export async function contactSheet(videoPath, shots, dir, aspect) {
  const frames = [];
  const times = sampleTimes(shots);
  for (let i = 0; i < times.length; i++) {
    const f = path.join(dir, `qa_${String(i).padStart(2, '0')}.png`);
    await run(ffmpegPath(), ['-y', '-v', 'error', '-ss', times[i].toFixed(3), '-i', videoPath, '-frames:v', '1', f]);
    frames.push(f);
  }
  const cols = aspect === '16:9' ? 3 : 4;
  const rows = Math.ceil(frames.length / cols);
  const sheet = path.join(dir, 'contact.png');
  await run(ffmpegPath(), ['-y', '-v', 'error', '-framerate', '1', '-i', path.join(dir, 'qa_%02d.png'),
    '-vf', `scale=${aspect === '16:9' ? 480 : 300}:-1,tile=${cols}x${rows}:padding=8:color=0x333333`, '-frames:v', '1', sheet]);
  for (const f of frames) fs.rmSync(f, { force: true });
  return sheet;
}

/**
 * 质检。返回 { passed, issues: [{shot, problems, note}], hints: [], checks: [...], cost: 0, sheet }
 */
export async function checkVideo({ videoPath, project, dir }) {
  const checks = [];
  const info = await probe(videoPath);
  const expected = project.shots[project.shots.length - 1].end;
  checks.push({ name: '时长与时间轴一致', ok: Math.abs(info.duration - expected) < 0.5, detail: `${info.duration.toFixed(1)} 秒 / 预期 ${expected.toFixed(1)} 秒` });
  checks.push({ name: '有配音', ok: info.hasAudio, detail: info.hasAudio ? '有' : '没有音轨' });

  const layout = [];
  const points = qaSamplePoints(project.shots);
  const inspected = await inspectLayout(project, points.map((p) => p.time)).catch(() => null);
  throwIfStopped(); // 停下时上面拿到的是空结果，不能当成"检查没通过"记下来
  if (inspected) {
    const byShot = new Map();
    inspected.forEach((r, idx) => {
      if (!r?.issues?.length) return;
      const shotIdx = points[idx]?.shot ?? idx;
      const bucket = byShot.get(shotIdx) || { kinds: new Set(), texts: new Set() };
      for (const x of r.issues) {
        bucket.kinds.add(x.kind);
        if (x.text) bucket.texts.add(`「${x.text}」`);
      }
      byShot.set(shotIdx, bucket);
    });
    for (const [shotIdx, bucket] of [...byShot.entries()].sort((a, b) => a[0] - b[0])) {
      layout.push({
        shot: shotIdx + 1,
        problems: [...bucket.kinds].map((k) => LAYOUT_PROBLEMS[k] || k),
        note: [...bucket.texts].slice(0, 3).join(''),
      });
    }
  }
  checks.push({
    name: '版面（文字不出画、不被裁、不压字幕）',
    ok: inspected !== null && layout.length === 0,
    detail: inspected === null ? '版面检查异常，未完成校验' : (layout.length ? `${layout.length} 个镜头有问题` : '全部正常'),
  });

  const sheet = await contactSheet(videoPath, project.shots, dir, project.aspect);
  return { passed: checks.every((c) => c.ok), issues: layout, hints: [], checks, cost: 0, sheet };
}
