// 出片：时间轴 → 合成页逐帧渲染（Electron 里的渲染器）→ 和配音轨合成 mp4
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { run, ffmpegPath } from '../media.js';
import { addSfx } from './sfx.js';
import { addBgm } from './bgm.js';
import { renderShots } from './clips.js';
import { session } from '../state.js';
import { taskSignal } from '../task.js';

let frameRenderer = null;

/** Mac 应用启动时注入渲染器；网页版（纯 Node）没有浏览器可用 */
export function setFrameRenderer(r) {
  frameRenderer = r;
  session.canRender = !!r; // 界面据此决定要不要显示动画入口
}
export function hasFrameRenderer() {
  return !!frameRenderer;
}
export const NO_RENDERER = '动画需要在小剪 Mac 应用里生成（网页版没有内置渲染器）';
export function getFrameRenderer() {
  if (!frameRenderer) throw new Error(NO_RENDERER);
  return frameRenderer;
}

export const SIZES = { '9:16': [1080, 1920], '16:9': [1920, 1080] };

/** 镜头里用到的图片素材：访问地址，和用来判断图片换没换的指纹 */
export function imagesOf(shots) {
  const images = {};
  const imageKeys = {};
  for (const s of shots) {
    const v = s.template === 'image_focus' && session.videos.get(s.params?.image);
    if (!v) continue;
    images[v.id] = v.url;
    imageKeys[v.id] = fs.existsSync(v.path) ? crypto.createHash('sha1').update(fs.readFileSync(v.path)).digest('hex') : '';
  }
  return { images, imageKeys };
}

/** 项目 → 合成页需要的数据（图片素材换成可访问的地址） */
export function buildComposition(project) {
  const [width, height] = SIZES[project.aspect] || SIZES['9:16'];
  const { images, imageKeys } = imagesOf(project.shots);
  return {
    width, height, theme: project.theme, captions: project.captions !== false, images, imageKeys,
    shots: project.shots.map((s) => ({
      template: s.template, params: s.params, narration: s.narration,
      start: s.start, end: s.end, audioStart: s.audioStart, audioDur: s.audioDur,
      ...(s.scale && s.scale !== 1 ? { scale: s.scale } : {}),
    })),
  };
}

/** 返回 { path, renderMs, sfxCount, rendered: 重新画了几个镜头 } */
export async function renderProject(project, dir, { onProgress } = {}) {
  const composition = buildComposition(project);
  const t0 = Date.now();
  const list = path.join(dir, `concat_${t0}.txt`);
  const out = path.join(dir, `final_${t0}.mp4`);
  try {
    const { files, rendered } = await renderShots(getFrameRenderer(), composition, { onProgress });
    fs.writeFileSync(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'\n`).join(''));
    const sfxed = addSfx(path.join(dir, 'narration.wav'), project.shots, project.sfx || 'off', path.join(dir, 'mix_sfx.wav'));
    const audio = addBgm(sfxed.path, { bgm: project.bgm || 'off', theme: project.theme }, path.join(dir, 'mix_bgm.wav'));
    await run(ffmpegPath(), [
      '-y', '-f', 'concat', '-safe', '0', '-i', list, '-i', audio.path,
      '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', out,
    ]);
    return { path: out, rendered, renderMs: Date.now() - t0, sfxCount: sfxed.count, failed: { bgm_failed: !!audio.failed, sfx_failed: !!sfxed.failed } };
  } catch (err) {
    fs.rmSync(out, { force: true });
    throw err;
  } finally {
    fs.rmSync(list, { force: true });
  }
}

export async function renderStills(project, times, outPaths) {
  await getFrameRenderer().renderStills({ composition: buildComposition(project), times, outPaths, signal: taskSignal() });
}

/** 同一个时刻，每套主题各出一张小图（给用户挑风格），返回图片路径 */
export async function renderThemePreviews(project, time, themes, outPathOf) {
  const items = themes.map((theme) => ({ theme, outPath: outPathOf(theme) }));
  await getFrameRenderer().renderThemes({ composition: buildComposition(project), time, items, width: project.aspect === '16:9' ? 720 : 480, signal: taskSignal() });
  return items;
}

/** 每个镜头在动画停稳的时刻做一次版面检查 */
export async function inspectLayout(project, times) {
  if (!frameRenderer) return null;
  return frameRenderer.inspect({ composition: buildComposition(project), times, signal: taskSignal() });
}
