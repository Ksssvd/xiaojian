// 时间轴：镜头时长由这一句的真实配音时长决定（画面跟着声音走），再拼出整条配音轨。
import { run, ffmpegPath } from '../media.js';

export const LEAD_IN = 0.2;   // 镜头切进来后停 0.2 秒再开口，给画面一个"进场"
export const TAIL = 0.35;     // 说完后留 0.35 秒，让观众看清画面
export const MIN_SHOT = 2.4;  // 最短镜头，避免一闪而过
export const END_HOLD = 0.8;  // 最后一个镜头多停一会儿
export const FPS = 30;

/** shots: [{ audioDur }] → 每个镜头加上 start / end / audioStart（秒）。时长取整到帧，各镜头分开渲染再拼起来才严丝合缝 */
export function layoutShots(shots) {
  let frame = 0;
  return shots.map((s, i) => {
    const last = i === shots.length - 1;
    const dur = Math.max(MIN_SHOT, LEAD_IN + s.audioDur + TAIL + (last ? END_HOLD : 0));
    const start = frame;
    frame += Math.ceil(dur * FPS - 1e-6);
    return { ...s, start: round(start / FPS), end: round(frame / FPS), audioStart: LEAD_IN };
  });
}

const round = (x) => Math.round(x * 1e7) / 1e7;

/** 把每句配音放到它镜头的位置上，拼成一条和视频等长的音轨（48kHz 立体声） */
export async function mixNarration(shots, files, outPath) {
  const total = shots[shots.length - 1].end;
  const inputs = files.flatMap((f) => ['-i', f]);
  const parts = shots.map((s, i) => {
    const delayMs = Math.round((s.start + s.audioStart) * 1000);
    return `[${i}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${delayMs}|${delayMs}[a${i}]`;
  });
  const filter = `${parts.join(';')};${shots.map((_, i) => `[a${i}]`).join('')}amix=inputs=${shots.length}:normalize=0,apad=whole_dur=${total.toFixed(3)},atrim=0:${total.toFixed(3)}[out]`;
  await run(ffmpegPath(), ['-y', ...inputs, '-filter_complex', filter, '-map', '[out]', '-c:a', 'pcm_s16le', outPath]);
  return total;
}
