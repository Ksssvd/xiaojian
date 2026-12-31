// ffmpeg/ffprobe 封装：探测、剪切拼接、叠加字幕、调色
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { framesOf } from '../web/edl.js';
import { stoppedError, taskSignal, throwIfStopped } from './task.js';

// 优先用环境变量（.env 或 Mac 应用设置的路径），否则用随应用打包的（scripts/fetch-ffmpeg.mjs 下载到 vendor/ffmpeg）
// 打包后二进制在 app.asar.unpacked 里，路径要从 app.asar 换过去才能执行
const bundled = (name) => path.join(import.meta.dirname, '..', 'vendor', 'ffmpeg', name)
  .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
export function ffmpegPath() {
  return process.env.FFMPEG || bundled('ffmpeg');
}
export function ffprobePath() {
  return process.env.FFPROBE || bundled('ffprobe');
}
const FFMPEG = ffmpegPath;
const FFPROBE = ffprobePath;

/** 跑一条命令。属于某一轮活的，用户点「停止」时立刻结束它。nice：让出处理器的程度，越大越靠后 */
export function run(cmd, args, { onStderrLine, nice } = {}) {
  const signal = taskSignal();
  throwIfStopped(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    if (nice && child.pid) try { os.setPriority(child.pid, nice); } catch { /* 已经跑完了 */ }
    const kill = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', kill, { once: true });
    let stdout = '';
    let stderrTail = [];
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => {
      const lines = d.toString().split('\n').filter(Boolean);
      stderrTail = stderrTail.concat(lines).slice(-15);
      if (onStderrLine) lines.forEach(onStderrLine);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) reject(stoppedError());
      else if (code === 0) resolve({ stdout, stderr: stderrTail.join('\n') });
      else reject(new Error(`${path.basename(cmd)} 退出码 ${code}:\n${stderrTail.join('\n')}`));
    });
  });
}

// 只认真正的音视频和图片。播放清单、拼接列表（可以伪装成 .mp4）会让 ffmpeg 去读电脑上的其他文件，一律不收
const FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mp3,wav,aac,flac,image2,png_pipe,jpeg_pipe,webp_pipe,gif';

export async function probe(file) {
  const { stdout } = await run(FFPROBE(), [
    '-v', 'error', '-format_whitelist', FORMATS, '-print_format', 'json', '-show_format', '-show_streams', file,
  ]);
  const info = JSON.parse(stdout);
  const v = (info.streams || []).find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic); // 音频里带的封面图不算画面
  const a = (info.streams || []).find((s) => s.codec_type === 'audio');
  let fps = 30;
  if (v?.avg_frame_rate && v.avg_frame_rate !== '0/0') {
    const [n, d] = v.avg_frame_rate.split('/').map(Number);
    if (d && Number.isFinite(n / d) && n / d >= 10 && n / d <= 60) fps = n / d;
  }
  // 手机竖拍：像素按横屏存，另记一个旋转角度；ffmpeg 处理时会自动转正，这里报转正后的宽高
  const matrix = (v?.side_data_list || []).find((d) => d.rotation !== undefined);
  const rotation = Math.abs(Number(matrix?.rotation ?? v?.tags?.rotate ?? 0)) % 180;
  const swap = rotation > 45 && rotation < 135;
  return {
    duration: parseFloat(info.format?.duration || '0'),
    width: (swap ? v?.height : v?.width) || 0,
    height: (swap ? v?.width : v?.height) || 0,
    fps: Math.round(fps * 100) / 100,
    hasAudio: !!a,
    ...(['arib-std-b67', 'smpte2084'].includes(v?.color_transfer) ? { hdr: true } : {}),
  };
}

/** HDR（iPhone 默认拍的高动态画面）转成普通画面：要叠上去的卡片是普通画面，不转会偏色、过亮 */
const TO_SDR = 'zscale=pin=bt2020:min=bt2020nc:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:param=0.5:desat=0:peak=10,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

export const ENC_ARGS = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
const AUD_ARGS = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];

const SAMPLE_RATE = 48000;

/** 最多同时跑 limit 个任务；任何一个失败就不再开新的，等已开始的收尾后抛出 */
async function mapLimit(items, limit, fn) {
  let next = 0;
  let failed = null;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try { await fn(items[i], i); } catch (err) { failed = failed || err; }
    }
  }));
  if (failed) throw failed;
}

/**
 * 把片段时长对齐到整数帧（向上取整，不吃掉片段结尾），并算出每段在成片里的起点。
 * 画面帧数和声音采样点都从同一个累计帧数换算，剪再多刀也不会越剪越偏。
 */
export function planFrames(segments, fps) {
  let cum = 0;
  return segments.map((s) => {
    const frames = framesOf(s, fps);
    const from = cum;
    cum += frames;
    const s0 = Math.round((from / fps) * SAMPLE_RATE);
    return { frames, out_start: from / fps, samples: Math.round((cum / fps) * SAMPLE_RATE) - s0 };
  });
}

/**
 * 剪出多个片段并拼接。segments: [{ path, start, end, hasAudio }]
 * 统一到 target { width, height, fps }，每段音频首尾淡化防爆音。
 * 画面和声音分开成段、分开拼，最后只压缩一次声音。返回 [{ frames, out_start }]（每段实际帧数和起点）。
 */
export async function cutAndConcat(segments, target, outPath, tmpDir) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const [width, height] = [target.width, target.height].map((x) => Math.floor(x / 2) * 2); // 录屏的宽高可能是奇数，编码器不收
  const { fps } = target;
  if (!width || !height) throw new Error('这个素材只有声音没有画面，暂时不能直接出片；请换成视频素材');
  const hdr = new Map();
  for (const { path: p } of segments) if (!hdr.has(p)) hdr.set(p, !!(await probe(p)).hdr);
  const mixed = new Set(hdr.values()).size > 1; // 高动态和普通的混着剪：都统一成普通画面，不然接起来会偏色
  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  const anyAudio = segments.some((s) => s.hasAudio);
  const plan = planFrames(segments, fps);
  const name = (i, ext) => path.join(tmpDir, `seg_${String(i).padStart(4, '0')}.${ext}`);
  try {
    await mapLimit(segments, 3, async (seg, i) => {
      const { frames, samples } = plan[i];
      const from = ['-ss', seg.start.toFixed(3)];
      // 从切点前的关键帧读起，再从切点处排帧：画面很久才变一次的录屏，切点上显示的是之前那一帧。
      // 画面比声音短时一直用最后一帧补，直到凑够帧数
      await run(FFMPEG(), ['-y', '-noaccurate_seek', ...from, '-i', seg.path, '-map', '0:V:0', '-an',
        '-vf', `fps=${fps},tpad=stop_mode=clone:stop=-1,fps=${fps}:start_time=0,${mixed && hdr.get(seg.path) ? `${TO_SDR},` : ''}${vf}`, '-frames:v', String(frames), ...ENC_ARGS, name(i, 'mp4')]);
      if (!anyAudio) return;
      if (seg.hasAudio) {
        const dur = samples / SAMPLE_RATE;
        const input = [...from, '-t', (dur + 0.5).toFixed(3), '-i', seg.path]; // 多读一点再按长度截断
        const fade = Math.min(0.03, dur * 0.15);
        await run(FFMPEG(), ['-y', ...input, '-map', (await soundOf(seg.path)).map, '-vn', '-af',
          `${fromStart(SAMPLE_RATE)},aformat=sample_fmts=s16:channel_layouts=stereo,apad,atrim=end_sample=${samples},` +
          `afade=t=in:st=0:d=${fade.toFixed(4)},afade=t=out:st=${(dur - fade).toFixed(4)}:d=${fade.toFixed(4)}`,
          '-c:a', 'pcm_s16le', name(i, 'wav')]);
      } else {
        // 有声/无声混剪：无声段补等长静音
        await run(FFMPEG(), ['-y', '-f', 'lavfi', '-i', `anullsrc=r=${SAMPLE_RATE}:cl=stereo`,
          '-af', `atrim=end_sample=${samples}`, '-c:a', 'pcm_s16le', name(i, 'wav')]);
      }
    });
    const concat = (ext) => {
      const list = path.join(tmpDir, `concat_${ext}.txt`);
      const esc = (p) => p.replace(/'/g, "'\\''");
      fs.writeFileSync(list, segments.map((_, i) => `file '${esc(name(i, ext))}'`).join('\n') + '\n');
      return ['-f', 'concat', '-safe', '0', '-i', list];
    };
    await run(FFMPEG(), anyAudio
      ? ['-y', ...concat('mp4'), ...concat('wav'), '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', ...AUD_ARGS, '-movflags', '+faststart', outPath]
      : ['-y', ...concat('mp4'), '-c', 'copy', '-movflags', '+faststart', outPath]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true }); // 中间文件很大，用完即删
  }
  return plan.map(({ frames, out_start }) => ({ frames, out_start }));
}

const sounds = new Map();
/**
 * 这个文件用哪条音轨：{ map, codec, redo }，没有声音时 map 是 null。录屏常有好几条（系统声、麦克风），
 * 转写、量音量、剪辑、卡片、字幕、调色都用这里选的同一条：第一条有声音的。
 * redo：旧版转写选的不是这一条，或者没算开头那段空白，以前的转写结果不能再用
 */
export async function soundOf(file) {
  const st = fs.statSync(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (sounds.has(key)) return sounds.get(key);
  const { stdout } = await run(FFPROBE(), ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name,channels,start_time:stream_disposition=default:format=start_time', '-of', 'json', file]);
  const info = JSON.parse(stdout);
  const list = (info.streams || []).map((s, i) => ({ i, codec: s.codec_name, channels: s.channels || 0, main: !!s.disposition?.default, start: Number(s.start_time) || 0 }));
  let pick = list[0];
  if (list.length > 1) {
    for (const s of [...list].sort((a, b) => b.main - a.main)) {
      let peak = -Infinity;
      try {
        await run(FFMPEG(), ['-hide_banner', '-nostats', '-t', '600', '-i', file, '-map', `0:a:${s.i}`, '-af', 'volumedetect', '-f', 'null', '-'],
          { onStderrLine: (l) => { const m = /max_volume: (-?[\d.]+) dB/.exec(l); if (m) peak = Number(m[1]); } });
      } catch (err) { if (err.stopped) throw err; } // 解不开的音轨（如 iPhone 空间音频）跳过
      if (peak > -50) { pick = s; break; }
    }
  }
  const old = [...list].sort((a, b) => b.main - a.main || b.channels - a.channels)[0]; // 旧版转写时 ffmpeg 自己选的那条
  const sound = !pick ? { map: null } : { map: `0:a:${pick.i}`, codec: pick.codec, redo: pick !== old || pick.start - (Number(info.format?.start_time) || 0) >= 0.15 };
  sounds.set(key, sound);
  return sound;
}
/** 声音从视频开头算起：音轨比画面晚开始时，前面补上空白，时间才对得上 */
export const fromStart = (rate) => `aresample=${rate}:async=1:first_pts=0`;
/** 声音原样带过去；相机、录屏的 MOV 常是没压缩的声音，mp4 装不下，要转一下 */
export async function keepAudio(file) {
  const { map, codec } = await soundOf(file);
  return map ? ['-map', map, ...(['aac', 'mp3'].includes(codec) ? ['-c:a', 'copy'] : AUD_ARGS)] : [];
}
/** 录屏的宽高可能是奇数，编码器不收：裁掉一个像素 */
const EVEN = 'crop=trunc(iw/2)*2:trunc(ih/2)*2:0:0';
/** 要在画面上叠东西、调色之前先过一遍：宽高取偶，HDR 转成普通画面 */
export async function plainPicture(file) {
  return (await probe(file)).hdr ? `${EVEN},${TO_SDR}` : EVEN;
}

/** 在线播放用的小画面版：短边最多 540，声音画面合计约 0.6 Mbps，慢线路也能边下边播。写到 maxBytes 就停；优先级低，不影响主人自己用 */
export async function lightVideo(file, outPath, maxBytes) {
  const { hdr } = await probe(file);
  const { map } = await soundOf(file);
  const small = "scale='if(gt(iw,ih),-2,trunc(min(540,iw)/2)*2)':'if(gt(iw,ih),trunc(min(540,ih)/2)*2,-2)'";
  await run(FFMPEG(), ['-y', '-i', file, '-map', '0:V:0', ...(map ? ['-map', map] : []),
    '-vf', `${small}${hdr ? `,${TO_SDR}` : ''}`, '-fpsmax', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-crf', '26', '-maxrate', '520k', '-bufsize', '1040k', '-g', '60', '-c:a', 'aac', '-b:a', '64k', '-ac', '2', '-fs', String(maxBytes), '-movflags', '+faststart', '-f', 'mp4', outPath], { nice: 15 });
}

/** 把 subs.js 生成的 ffconcat 字幕轨叠加到视频上 */
export async function overlaySubtitles(videoPath, ffconcatPath, outPath) {
  await run(FFMPEG(), [
    '-y', '-i', videoPath,
    '-f', 'concat', '-safe', '0', '-i', ffconcatPath,
    '-filter_complex', '[1:v]format=rgba[sub];[0:V:0]' + await plainPicture(videoPath) + '[v];[v][sub]overlay=0:0:eof_action=pass[o]', '-map', '[o]',
    ...ENC_ARGS, ...await keepAudio(videoPath), outPath,
  ]);
  return outPath;
}

export const COLOR_PRESETS = {
  warm_cinematic: 'eq=contrast=1.06:saturation=1.12:brightness=0.015,colorbalance=rs=0.05:gs=0.01:bs=-0.05:rm=0.03:bm=-0.03',
  neutral_punch: 'eq=contrast=1.1:saturation=1.18',
  bw_film: 'hue=s=0,eq=contrast=1.18:brightness=0.02',
  cool_teal: 'eq=contrast=1.05:saturation=1.05,colorbalance=rs=-0.04:bs=0.05:rm=-0.02:bm=0.04',
};

const SAFE_COLOR_FILTERS = new Set([
  'eq', 'colorbalance', 'hue', 'vignette', 'unsharp',
  'vibrance', 'colorchannelmixer', 'exposure', 'negate', 'colortemperature', 'format',
]);

/** 严格白名单校验自定义调色滤镜链：禁止 drawtext / movie / metadata / curves(plot=) 等任何可读写文件的滤镜与参数 */
export function validateCustomFilter(vfChain) {
  const s = String(vfChain || '').trim();
  if (!s || s.length > 400) throw new Error('自定义调色滤镜为空或过长');
  if (/[;'"`\\/\r\n|<>]|(?:file|plot)\s*=/i.test(s)) {
    throw new Error('自定义调色滤镜包含不允许的字符或文件参数，请使用内置预设或纯调色滤镜');
  }
  for (const part of s.split(',')) {
    const seg = part.trim();
    if (!seg) throw new Error('自定义调色滤镜语法无效');
    const name = seg.split('=')[0].trim().toLowerCase();
    if (!SAFE_COLOR_FILTERS.has(name)) {
      throw new Error(`不允许使用滤镜「${name}」：自定义调色仅允许 ${[...SAFE_COLOR_FILTERS].join('、')}`);
    }
    const argStr = seg.includes('=') ? seg.slice(seg.indexOf('=') + 1) : '';
    if (argStr && !/^[A-Za-z0-9_=.:+-]+$/.test(argStr)) {
      throw new Error(`滤镜「${name}」参数包含非法字符`);
    }
  }
  return s;
}

export async function colorGrade(videoPath, vfChain, outPath) {
  await run(FFMPEG(), ['-y', '-i', videoPath, '-map', '0:V:0', '-vf', `${await plainPicture(videoPath)},${vfChain}`, ...ENC_ARGS, ...await keepAudio(videoPath), outPath]);
  return outPath;
}
