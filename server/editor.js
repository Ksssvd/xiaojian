// 剪辑的实际执行：AI 工具和文字稿页的"重新出片"共用这一层，保证两条路剪出来的东西一致。
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { backupFiles, flushLibrary, libraryFile, saveLibrary } from './library.js';
import { finalUrl, session, broadcast, broadcastVideo, draftOf, setDraft, nextOutputId, outside, publicVersions, sessionChanged, WORKSPACE } from './state.js';
import { outsideTask, untilStopped } from './task.js';
import { probe, cutAndConcat, overlaySubtitles, colorGrade, COLOR_PRESETS, validateCustomFilter } from './media.js';
import { snapSegments, removedWords } from './cutGuard.js';
import { renderSubs, remapWords, buildCaptions, toSrt, joinTokens, switchStyle } from './subs.js';
import { editDoc, cutSides, withFixes } from './cleanup.js';
import { loudnessEnvelope, findLoudGaps } from './audioLevel.js';
import { covers, loadDraft, noteKept, saveDraft, applyFixes, wordsHash, draftFile, putBackDraft, trackDrafts } from './edits.js';
import { loadProject, projectDir, restoreSnapshot } from './explainer/project.js';
import { codeFilmDir, loadCodeFilm, saveCodeFilm } from './explainer/codefilm.js';
import { placeInserts, renderInserts } from './inserts.js';
import { NO_SPEECH_MSG } from './transcribe.js';
import { captionChunks, captionMax } from '../web/explainer/kit.js';
import { clearGaps, compileEdl, docFromSegments, edlDuration, emptyDoc, gapRange, isLinear, normalizeDoc, sameCut, spansIn } from '../web/edl.js';

export const EDIT_DIR = path.join(WORKSPACE, 'edit');
const round3 = (x) => Math.round(x * 1000) / 1000;

/** 来源在演示数据目录以外的（见 outside），访客对话时不给 AI 看 */
export const hiddenFromGuest = (v) => session.guest && outside(v);

export function getVideo(id) {
  const v = session.videos.get(id);
  if (!v || hiddenFromGuest(v)) throw new Error(`找不到视频 ${id}，可用的有: ${[...session.videos.values()].filter((x) => !hiddenFromGuest(x)).map((x) => x.id).join(', ') || '（无）'}`);
  return v;
}

export async function registerOutput(filePath, extra = {}, reservedId = null) {
  const id = reservedId || nextOutputId();
  const info = await probe(filePath);
  const v = {
    id, kind: 'output', name: path.basename(filePath), path: filePath,
    url: `/files/edit/${path.basename(filePath)}`, status: 'ready', ...info, ...extra,
  };
  session.videos.set(id, v);
  made.getStore()?.push(id);
  sessionChanged();
  flushLibrary(); // 剪辑稿接着就会记下这个编号，先登记好，强退后编号不会被重复使用
  broadcastVideo('video_added', v);
  return v;
}

const made = new AsyncLocalStorage();
/** 做到一半失败或被用户停下：把 fn 里已经登记的中间成片清掉，不留半成品（已经定稿的不动） */
export async function keepOutputsOnSuccess(fn) {
  const ids = [];
  try {
    return await made.run(ids, fn);
  } catch (err) {
    // 已经定稿的留下，它的底层（没字幕、没卡片的那几版）也留下，不然以后换字幕会叠两层
    const keep = new Set();
    for (const { videoId } of session.versions) for (let id = videoId; id && !keep.has(id); id = session.videos.get(id)?.from) keep.add(id);
    for (const id of ids) {
      if (keep.has(id)) continue;
      const v = session.videos.get(id);
      session.videos.delete(id);
      if (v) fs.rmSync(v.path, { force: true });
      broadcast({ type: 'video_removed', id });
    }
    if (ids.length) sessionChanged();
    throw err;
  }
}

let turn = null; // 用户点停止时退回到的样子
/** 记下这一轮开始前的样子 */
export function markTurn() {
  turn = {};
  return remark();
}
/** 中途定稿以后，从定稿的样子重新记起：之后再停，只撤定稿后面的改动 */
function remark() {
  return Object.assign(turn, {
    videos: new Set(session.videos.keys()), parked: new Map([...session.videos].map(([id, v]) => [id, [v.parked, v.cards_skipped]])), final: session.final?.videoId, versions: session.versions.length, draft: draftOf(),
    edits: trackDrafts(),
    projects: new Map([...new Set([...session.videos.values()].map((v) => v.explainer).filter(Boolean))].flatMap((id) => { try { return [[id, loadProject(id)]]; } catch { return []; } })),
    films: new Map([...new Set([...session.videos.values()].map((v) => v.codefilm).filter(Boolean))].flatMap((id) => { try { return [[id, loadCodeFilm(id)]]; } catch { return []; } })),
  });
}
/** 用户点了停止：撤掉这一轮还没定稿的成片和剪辑稿改动。已经定稿的就保留。撤掉了东西返回 true */
export function undoTurn(before) {
  if (!before || session.final?.videoId !== before.final || session.versions.length !== before.versions) return false;
  let undone = false;
  for (const [id, v] of [...session.videos]) {
    if (v.kind !== 'output' || before.videos.has(id)) continue;
    session.videos.delete(id);
    fs.rmSync(v.path, { force: true });
    broadcast({ type: 'video_removed', id });
    undone = true;
  }
  const plain = ({ updatedAt, cost, ...p }) => JSON.stringify(p); // 花掉的钱退不回来，不算没撤掉的改动
  // 动画项目也回到这一轮开始前的内容。按内容比，不看有没有新成片：可能刚渲染完、还没登记就停了
  for (const [id, old] of before.projects) {
    try { if (plain(loadProject(id)) === plain(old)) continue; } catch { /* 读不出来也还原 */ }
    restoreSnapshot(old);
    undone = true;
  }
  for (const [id, old] of before.films) {
    try { if (plain(loadCodeFilm(id)) === plain(old)) continue; } catch { /* 读不出来也还原 */ }
    saveCodeFilm(old);
    undone = true;
  }
  for (const [id, old] of before.edits) {
    const rev = putBackDraft(id, old);
    if (rev === null) continue;
    broadcast({ type: 'edit_updated', source_id: id, rev });
    undone = true;
  }
  for (const [id, [parked, skipped]] of before.parked) {
    const v = session.videos.get(id);
    if (!v || v.parked === parked) continue;
    if (parked) Object.assign(v, { parked, cards_skipped: skipped });
    else { delete v.parked; delete v.cards_skipped; }
    undone = true;
  }
  if (before.draft && !draftOf()) setDraft(before.draft);
  if (undone && !session.guest) noteForAgent(`上一轮用户点了停止，那一轮里还没定稿的剪辑和成片都已撤销、不存在了。当前成品${session.final ? `仍是 ${session.final.videoId}` : '还没有'}。用户要继续时按原来的要求重新做。`);
  sessionChanged();
  return undone;
}

/** 生成一条新的剪辑产物：make(输出路径, 编号) 写出文件并返回要一起登记的信息；失败不留下残缺文件 */
export async function makeOutput(suffix, make) {
  const outId = nextOutputId();
  const outPath = path.join(EDIT_DIR, `${outId}_${suffix}.mp4`);
  fs.mkdirSync(EDIT_DIR, { recursive: true });
  try {
    return await registerOutput(outPath, await make(outPath, outId), outId);
  } catch (err) {
    fs.rmSync(outPath, { force: true });
    throw err;
  }
}

/** 把两层剪辑映射展平为直接指向原始素材的映射，支持对已有产物二次剪辑后继续对齐字幕 */
export function composeClipMap(inputs, getVideoFn) {
  const flat = [];
  let cursor = 0;
  for (const s of inputs) {
    const src = getVideoFn(s.source_id);
    const base = s.out_start ?? cursor;
    if (src?.kind === 'output' && Array.isArray(src.map) && src.map.length) {
      for (const m of src.map) {
        const mStart = m.out_start;
        const mEnd = m.out_start + (m.end - m.start);
        const ovStart = Math.max(s.start, mStart);
        const ovEnd = Math.min(s.end, mEnd);
        if (ovEnd > ovStart + 1e-6) {
          flat.push({
            source_id: m.source_id, start: round3(m.start + (ovStart - mStart)), end: round3(m.start + (ovEnd - mStart)),
            out_start: round3(base + (ovStart - s.start)),
          });
        }
      }
    } else {
      flat.push({ source_id: s.source_id, start: s.start, end: s.end, out_start: round3(base) });
    }
    cursor = base + (s.end - s.start);
  }
  return flat;
}

/** 素材里"没识别出字但有声音"的停顿；同一素材只量一次。量失败返回 null（当作不确定，不自动删） */
export function loudGapsOf(src) {
  if (src.loud !== undefined) return Promise.resolve(src.loud);
  if (!src.loudTask) {
    const words = src.words;
    // 结果会一直用下去，不能因为用户停了某一轮活就存成"没量到"
    src.loudTask = outsideTask(() => loudnessEnvelope(src.path))
      .then((env) => findLoudGaps(words, env, src.duration))
      .catch(() => null)
      .then((loud) => {
        delete src.loudTask;
        if (src.words === words) src.loud = loud;
        return loud;
      });
  }
  return untilStopped(src.loudTask);
}

/** 旧版剪的成片，稿子里没记下点名留的画面和气口：按实际剪出来的补上，不然改个字再出片画面就丢了 */
export function fillSpans(src) {
  const hash = wordsHash(src.words);
  const cur = loadDraft(src);
  for (const v of session.videos.values()) {
    if (v.edit?.source_id !== src.id || v.edit.words_hash !== hash || v.edit.doc.pads || !v.map || !isLinear(v.map)) continue;
    const old = v.edit.doc;
    const kept = compileEdl(src.words, old, src.duration);
    const exact = kept.length === v.map.length && kept.every((s, i) => Math.abs(s.start - v.map[i].start) < 0.034 && Math.abs(s.end - v.map[i].end) < 0.034);
    const doc = exact ? normalizeDoc(old, src.words.length) : docFromSegments(src.words, v.map, src.duration, old);
    v.edit = { ...v.edit, doc };
    sessionChanged();
    if (exact || cur.baseId !== v.id) continue;
    // 用户在这一版上又改过、还没出片的，改动留着，只补上缺的
    saveDraft(src, sameCut(cur.doc, old) ? { ...doc, fixes: cur.doc.fixes } : { ...cur.doc, keepSpans: doc.keepSpans, pads: doc.pads, cutGaps: [...cur.doc.cutGaps, ...doc.cutGaps.filter((i) => !old.cutGaps.includes(i))] });
  }
}

/** 字幕、卡片、按稿子剪，都要成片用到的每条素材有文字稿：缺一条就会少一段话，宁可先不做。没人说话的素材不算缺。publicly：给访客看，不写素材名 */
function needWords(v, publicly = session.guest, lack = '现在做字幕会缺一段') {
  for (const id of new Set((v.map || []).map((m) => m.source_id))) {
    const src = session.videos.get(id);
    const stop = (why) => { throw Object.assign(new Error(why), { status: 409, code: 'no_transcript' }); };
    if (!src) stop(`这条成片用到的一条素材已经找不到了，${lack}，所以没有做`);
    const name = publicly ? '有一条素材' : `【${src.name}】`;
    if (src.status === 'transcribing') stop(`${name}还在转写，${lack}。等转写好了再试`);
    if (src.status === 'error' && src.error !== NO_SPEECH_MSG) stop(`${name}没有转写成功，${lack}。先在对话里点「重试」转写好再来`);
  }
}

async function renderCut(inputs, extra, recipe) {
  for (const s of inputs) { const v = getVideo(s.source_id); if (!v.width || !v.height) throw new Error(`${v.id} 只有声音没有画面，暂时不能直接出片；请换成视频素材`); }
  const first = getVideo(inputs[0].source_id);
  return makeOutput('cut', async (outPath, outId) => {
    const plan = await cutAndConcat(
      inputs.map((s) => { const v = getVideo(s.source_id); return { path: v.path, start: s.start, end: s.end, hasAudio: v.hasAudio }; }),
      { width: first.width, height: first.height, fps: first.fps || 30 },
      outPath, path.join(WORKSPACE, 'tmp', outId),
    );
    const map = composeClipMap(inputs.map((s, i) => ({ ...s, out_start: plan[i].out_start })), getVideo);
    return { map, recipe: recipe || {}, ...(typeof extra === 'function' ? extra(map) : extra) };
  });
}

/**
 * 按剪辑稿剪一条（不含字幕和调色）。mark 跟着成片走，加字幕、调色后的版本也带着：
 * by 谁剪的；user_cut 用户亲手删的词；auto_gaps 按秒数自动压掉的停顿；kept_pauses 用户在对话里说要留的停顿
 */
export async function cutByDoc(src, doc, mark = {}) {
  const segs = compileEdl(src.words, doc, src.duration);
  if (!segs.length) throw Object.assign(new Error('内容全被删光了，至少留一句'), { status: 400, code: 'empty_edit' });
  return renderCut(segs.map((s) => ({ source_id: src.id, ...s })), { edit: { source_id: src.id, words_hash: wordsHash(src.words), doc, ...mark } });
}

/**
 * AI 的剪辑请求。只用到一条素材、按原顺序（包括在它的成片上再剪）→ 换成剪辑稿，从原素材剪；
 * 多素材拼接 / 调换顺序 → 按给定片段剪，没有剪辑稿。
 */
export async function cutSegments(rawSegs, { pace } = {}) {
  if (!Array.isArray(rawSegs) || !rawSegs.length) throw new Error('segments 不能为空');
  for (const s of rawSegs) {
    const v = getVideo(s.source_id);
    if (v.isImage) throw new Error(`${s.source_id} 是图片，不能当视频片段剪`);
    if (!(Number(s.end) > Number(s.start))) throw new Error(`非法片段 ${s.source_id} [${s.start}, ${s.end}]（素材时长 ${v.duration}s）`);
  }
  const warnings = [];
  const first = getVideo(rawSegs[0].source_id);
  const clean = rawSegs.map((s) => ({ source_id: s.source_id, start: Math.max(0, Number(s.start)), end: Math.min(Number(s.end), getVideo(s.source_id).duration) }));
  const ids = [...new Set(clean.map((s) => s.source_id))];
  const layersOf = (id) => recipeOf(getVideo(id));
  const base = ids.length === 1 ? first : null;
  const flat = composeClipMap(clean, getVideo); // 换算到原素材的时间
  const src = session.videos.get(flat[0]?.source_id);
  const lack = '现在剪会丢掉字幕、卡片或剪辑记录';
  if (ids.some((id) => getVideo(id).edit || layersOf(id).subtitle || layersOf(id).inserts)) needWords({ map: flat }, undefined, lack);
  // 几条成片调过不同的色时，合不成一份
  const byScript = src?.kind === 'source' && src.words?.length && flat.every((s) => s.source_id === src.id) && isLinear(flat) && (base || !ids.some((id) => layersOf(id).color));
  // 要补回来的层：多条拼在一起时，卡片合成一份，字幕样式用第一条有字幕的
  const layers = (found) => {
    const cards = found('inserts');
    return { color: base ? found('color')[0] : undefined, ...(cards.length ? { inserts: { ...cards[0], items: [...new Map(cards.flatMap((c) => c.items).map((c) => [c.id, c])).values()] } } : {}), subtitle: found('subtitle')[0] };
  };
  let out;
  if (byScript) {
    const edit = base?.edit?.source_id === src.id && base.edit.words_hash === wordsHash(src.words) ? base.edit : null;
    const old = edit?.doc;
    let doc = docFromSegments(src.words, flat, src.duration, { pace: pace || old?.pace, fixes: loadDraft(src).doc.fixes, keepSpans: old?.keepSpans });
    const loud = await loudGapsOf(src);
    // 有声停顿完整留下，除非：在成片上再剪、那一版已经压掉了；或者点名只要其中一段画面
    const oldCut = new Set(old?.cutWords);
    const cutSet = new Set(doc.cutWords);
    const n = src.words.length;
    const lengthIn = (i) => { const g = gapRange(src.words, i, src.duration); return { all: g.end - g.start, kept: edlDuration(spansIn(doc, g)) }; };
    const protect = (loud?.speech || []).filter((i) => {
      if (old && !old.keepGaps.includes(i) && (old.cutGaps.includes(i) || cutSides(oldCut, i, n))) return false;
      const { all, kept } = lengthIn(i);
      return !kept || all - kept <= 0.06;
    });
    const beside = protect.filter((i) => cutSides(cutSet, i, n) === 1);
    const saved = [...protect.filter((i) => doc.cutGaps.includes(i) && !cutSides(cutSet, i, n)), ...beside.filter((i) => !lengthIn(i).kept)];
    doc = clearGaps(doc, src.words, src.duration, protect);
    doc = normalizeDoc({ ...doc, cutGaps: doc.cutGaps.filter((i) => !protect.includes(i)), keepGaps: beside }, n);
    if (saved.length) warnings.push(`有 ${saved.length} 处停顿里有声音但没识别出字，为防误删已整段保留，成片会比要求的长一点；用户可以在「文字稿」页自己决定`);
    // 按时间点名剪掉的不算“自动压的停顿”：之后放宽停顿时不能放回来
    const auto = (edit?.auto_gaps || []).filter((i) => doc.cutGaps.includes(i) && !cutSides(cutSet, i, n));
    out = await cutByDoc(src, doc, { auto_gaps: auto, ...(edit?.user_cut ? { user_cut: edit.user_cut.filter((i) => cutSet.has(i)) } : {}) });
    out = await stack(out, layers((l) => ids.map((id) => layersOf(id)[l]).filter(Boolean)));
  } else {
    const snapped = snapSegments(clean, getVideo);
    snapped.forEach((s) => {
      if (s.end - s.start < 0.15 - 1e-6) throw new Error(`片段太短 ${s.source_id} [${s.start}, ${s.end}]，至少 0.15s`);
    });
    // 在成片上再剪：从没加字幕的那一版剪（只有一条成片时连调色也退掉），剪完再统一补回来，否则之后换字幕会叠两层
    const plain = new Map(ids.map((id) => [id, beneath(getVideo(id), base ? 'color' : 'inserts')]));
    const under = base ? plain.get(base.id).recipe || {} : {};
    out = await renderCut(snapped.map((s) => ({ ...s, source_id: plain.get(s.source_id).id })), {}, under);
    out = await stack(out, layers((l) => [...plain].filter(([id, p]) => !p.recipe?.[l] && layersOf(id)[l]).map(([id]) => layersOf(id)[l])));
    // 多素材 / 调序时不能逐处保护，把可能误删的有声停顿如实报出来
    for (const id of new Set(out.map.map((m) => m.source_id))) {
      const src = session.videos.get(id);
      if (!src?.words?.length) continue;
      const loud = await loudGapsOf(src);
      const lost = (loud?.speech || []).filter((i) => {
        const mid = ((i < 0 ? 0 : src.words[i].e) + (src.words[i + 1]?.s ?? src.duration)) / 2;
        const inRange = (m) => m.source_id === id && mid >= m.start && mid < m.end;
        const near = out.map.some((m) => m.source_id === id && Math.abs(m.end - (i < 0 ? 0 : src.words[i].e)) < 0.4);
        return near && !out.map.some(inRange);
      });
      if (lost.length) warnings.push(`${id} 有 ${lost.length} 处被剪掉的停顿里有声音但没识别出字，请提醒用户听一下接口处`);
    }
  }
  syncDraft(out);
  const sources = Object.fromEntries(out.map.map((m) => [m.source_id, session.videos.get(m.source_id)]));
  return { video: out, removed: removedWords(out.map, sources), warnings };
}

/** 一条视频在自己时间轴上的字幕词。fixesOf(素材) 给出用哪一份改错字 */
function subtitleWords(v, fixesOf = (src) => loadDraft(src).doc.fixes) {
  if (v.kind === 'source') {
    if (!v.words) throw new Error(`${v.id} 还没有文字稿`);
    return applyFixes(v.words, fixesOf(v));
  }
  if (!v.map) throw new Error(`${v.id} 没有剪辑映射信息，无法对齐字幕`);
  const out = [];
  for (const seg of v.map) {
    const src = session.videos.get(seg.source_id);
    if (!src?.words?.length) continue;
    out.push(...remapWords(applyFixes(src.words, fixesOf(src)), [seg]));
  }
  return out.sort((a, b) => a.s - b.s);
}

// 成片由下往上四层：剪辑 → 调色 → 动画卡片 → 字幕。改哪一层，就退回到没加过这一层的那一版重做，
// 再把上面的几层原样补回来：不会叠两层字幕，调色不会改到字幕和卡片的颜色，字幕永远在最上面。
const LAYERS = ['color', 'inserts', 'subtitle'];
/** 这条成片用了哪些层（含暂时没有地方放的卡片、没有话可配的字幕） */
export const recipeOf = (v) => ({ ...(v?.parked ? { inserts: v.parked } : {}), ...(v?.sub_parked ? { subtitle: v.sub_parked } : {}), ...v?.recipe });
/** 退回到没有 layer 这一层（和它上面各层）的那一版；找不到就停在能找到的最早一版 */
function beneath(video, layer) {
  const above = LAYERS.slice(LAYERS.indexOf(layer));
  let v = video;
  while (above.some((l) => v.recipe?.[l]) && v.from && session.videos.has(v.from)) v = session.videos.get(v.from);
  return v;
}
/** 在 v 上依次补 recipe 里有、v 还没有的层 */
async function stack(v, recipe, onStatus = () => {}) {
  for (const l of LAYERS) {
    if (!recipe?.[l] || v.recipe?.[l]) continue;
    if (l === 'color') { onStatus('调色中…'); v = await colorLayer(v, recipe.color); }
    if (l === 'inserts') v = await insertLayer(v, recipe.inserts, onStatus);
    // 一个词都没留（只剩点名的画面）：样式先记着，之后把话加回来字幕也回来
    if (l === 'subtitle' && (needWords(v), !subtitleWords(v).length)) { v.sub_parked = recipe.subtitle; sessionChanged(); continue; }
    if (l === 'subtitle') { onStatus('加字幕中…'); v = (await subtitleLayer(v, recipe.subtitle)).video; }
  }
  return v;
}
const fullMap = (v) => v.map || (v.kind === 'source' ? [{ source_id: v.id, start: 0, end: v.duration, out_start: 0 }] : undefined);
const carry = (v) => {
  const map = fullMap(v);
  const edit = v.edit ? { ...v.edit } : (v.kind === 'source' && v.words?.length ? { source_id: v.id, words_hash: wordsHash(v.words), doc: { ...docFromSegments(v.words, map, v.duration), fixes: loadDraft(v).doc.fixes } } : undefined);
  // 错字永远用最新的：用户刚改完字就让 AI 加字幕、调色，也要生效
  const src = edit && session.videos.get(edit.source_id);
  if (src?.words && wordsHash(src.words) === edit.words_hash) edit.doc = { ...edit.doc, fixes: loadDraft(src).doc.fixes };
  return { map, ...(edit ? { edit } : {}), ...(v.explainer ? { explainer: v.explainer, snapshot: v.snapshot } : {}), ...(v.codefilm ? { codefilm: v.codefilm, codefilmSnapshot: v.codefilmSnapshot } : {}) };
};
/** 烧字幕时各素材用的改错字，跟着成片存下来：之后再改字，导出旧版的字幕文件仍和画面一致 */
const fixesUsed = (v) => Object.fromEntries([...new Set(fullMap(v).map((m) => m.source_id))].map((id) => [id, session.videos.get(id)]).filter(([, s]) => s?.words).map(([id, s]) => [id, loadDraft(s).doc.fixes]));

// 收着的卡片以手上这一版为准：底下那版可能还记着用户已经删掉的
export async function addSubtitles(video, style = {}, onStatus) {
  const v = beneath(video, 'subtitle');
  const { inserts } = recipeOf(video);
  if (inserts) {
    // 刚改过错字的话，底下那版的卡片可能还写着旧数字，收着的卡片也可能又对得上了：能放的卡片变了就重做卡片那一层
    const base = beneath(v, 'inserts');
    const ids = (list) => (list || []).map((c) => c.id).sort().join();
    if (ids(placeInserts(base, inserts.items).placed) !== ids(v.cards)) return subtitleLayer(await insertLayer({ ...base }, inserts, onStatus), style);
  }
  return subtitleLayer(v, style, video);
}

async function subtitleLayer(v, style, { parked, cards_skipped } = v) {
  if (!v.width || !v.height) throw new Error('只有声音没有画面，不能加字幕');
  needWords(v);
  const words = subtitleWords(v);
  if (!words.length) throw new Error('没有可用的字幕词');
  let chunks = 0;
  const video = await makeOutput('sub', async (outPath, outId) => {
    const subsDir = path.join(WORKSPACE, 'tmp', `${outId}_subs`);
    try {
      const subs = await renderSubs({
        words, segments: [{ start: 0, end: v.duration, out_start: 0 }],
        duration: v.duration, video_w: v.width, video_h: v.height, out_dir: subsDir, style,
      });
      chunks = subs.chunks;
      await overlaySubtitles(v.path, subs.ffconcat, outPath);
    } finally {
      fs.rmSync(subsDir, { recursive: true, force: true });
    }
    return { ...carry(v), from: v.id, recipe: { ...v.recipe, subtitle: style }, sub_fixes: fixesUsed(v), ...(v.cards ? { cards: v.cards } : {}), ...(parked ? { parked } : {}), ...(cards_skipped ? { cards_skipped } : {}) };
  });
  return { video, chunks };
}

/** 加动画卡片。剪掉了对应那句话的卡片跳过，都没了就等于没有这一层 */
async function insertLayer(v, inserts, onStatus = () => {}) {
  if (!v.width || !v.height) throw new Error('只有声音没有画面，不能加动画卡片');
  needWords(v, undefined, '现在放动画卡片会漏掉几张');
  const plan = placeInserts(v, inserts.items);
  const reasons = (skipped) => skipped.map(({ item, reason }) => ({ id: item.id, reason }));
  if (!plan.placed.length) {
    Object.assign(v, { parked: inserts, cards_skipped: reasons(plan.skipped) }); // 对应的话都剪掉了：卡片先记着，之后把话加回来还能回来
    return v;
  }
  return makeOutput('cards', async (outPath) => {
    const { placed, skipped } = await renderInserts(v, inserts, outPath, { onStatus });
    return {
      ...carry(v), from: v.id, recipe: { ...v.recipe, inserts },
      cards: placed.map(({ id, start, end, layout, template }) => ({ id, start, end, layout, template })),
      cards_skipped: reasons(skipped),
    };
  });
}

/** 换一套动画卡片（items 为空就是全部拿掉），调色和字幕原样保留 */
export async function setInserts(video, inserts, { onStatus } = {}) {
  const under = beneath(video, 'inserts');
  const base = { ...under }; // 用副本：做到一半停下时，原来那一版记着的卡片不能丢
  const recipe = { ...video.recipe };
  delete recipe.inserts;
  delete base.parked;
  delete base.cards_skipped;
  if (inserts?.items.length) recipe.inserts = inserts;
  const out = await stack(base, recipe, onStatus);
  if (out !== base) return out;
  if (base.parked && under.kind === 'output') Object.assign(under, { parked: base.parked, cards_skipped: base.cards_skipped }); else { delete under.parked; delete under.cards_skipped; } // 没有新成片，只是换了记着的卡片
  sessionChanged();
  return under;
}

/** 调色参数 → ffmpeg 滤镜（含白名单校验） */
export function colorFilter({ preset, custom_filter } = {}) {
  if (custom_filter) return validateCustomFilter(custom_filter);
  const vf = Object.hasOwn(COLOR_PRESETS, preset || 'warm_cinematic') ? COLOR_PRESETS[preset || 'warm_cinematic'] : null;
  if (!vf) throw new Error(`未知预设 "${preset}"，可用: ${Object.keys(COLOR_PRESETS).join(', ')}，或用 custom_filter 传纯调色滤镜`);
  return vf;
}

async function colorLayer(v, color) {
  const vf = colorFilter(color);
  if (!v.width || !v.height) throw new Error('只有声音没有画面，不能调色');
  return makeOutput('grade', async (outPath) => {
    await colorGrade(v.path, vf, outPath);
    return { ...carry(v), from: v.id, recipe: { ...v.recipe, color } };
  });
}

export async function applyColor(video, color) {
  const filter = colorFilter(color);
  const v = beneath(video, 'color');
  return { video: await stack(await colorLayer(v, color), { ...recipeOf(video), color }), filter };
}

/** 动画、代码成片改了内容重新渲染后，把当前成品上的调色补回来 */
export async function keepColor(v) {
  const cur = session.final && session.videos.get(session.final.videoId);
  const same = cur && ((v.explainer && cur.explainer === v.explainer) || (v.codefilm && cur.codefilm === v.codefilm));
  const color = same && recipeOf(cur).color;
  return color ? colorLayer(v, color) : v;
}

// ---------- 成品版本 ----------
function labelOf(v) {
  if (v.codefilm) return '实验·代码成片';
  if (v.explainer) return '动画视频';
  // 多条拼接、调换顺序的没有剪辑稿，看它是不是一整条原片
  const [m] = v.map || [];
  const cut = v.edit ? v.edit.doc.cutWords.length + v.edit.doc.cutGaps.length > 0 : m && (v.map.length > 1 || m.start > 0.05 || m.end < (session.videos.get(m.source_id)?.duration ?? 0) - 0.05);
  const parts = [v.edit?.by === 'user' ? '手动修改' : cut ? '剪辑' : '', v.recipe?.color && '调色', v.recipe?.inserts && '动画卡片', v.recipe?.subtitle && '字幕'].filter(Boolean);
  return parts.join(' + ') || '成品';
}

/**
 * 让文字稿页的草稿跟上刚做出来 / 刚切换到的这条成片，同时绝不悄悄丢掉用户还没出片的修改：
 *   只加了字幕、调了色（剪法没变）→ 草稿原样保留；
 *   剪法换了 → 草稿换成新的，没出片的修改放进 stash，文字稿页可以一键找回。
 * 改过的错字始终保留最新的。
 */
export function syncDraft(v, say = broadcast) {
  // 退回到一刀没剪的原片（比如把唯一的一层动画卡片拿掉了）：稿子也回到没剪的样子
  if (v.kind === 'source' && !v.isImage && loadDraft(v).baseId) {
    const cur = loadDraft(v);
    const base = session.videos.get(cur.baseId)?.edit?.doc || emptyDoc();
    const mine = !sameCut(cur.doc, base) && !sameCut(cur.doc, emptyDoc()); // 还没出片的修改收起来，可以一键找回
    const d = saveDraft(v, { ...emptyDoc(), fixes: cur.doc.fixes }, { baseId: null, stash: mine ? [...cur.stash, cur.doc].slice(-10) : cur.stash });
    return say({ type: 'edit_updated', source_id: v.id, rev: d.rev });
  }
  const src = v.edit && session.videos.get(v.edit.source_id);
  // 刚重新打开、文字稿还没取回来时也要跟着换：稿子不跟上，画面退回去了，之后改的却是另一版
  if (!src || (src.words && wordsHash(src.words) !== v.edit.words_hash)) return;
  const cur = loadDraft(src);
  const base = session.videos.get(cur.baseId)?.edit?.doc || emptyDoc();
  const unrendered = !sameCut(cur.doc, base);
  const sameAsNew = sameCut(cur.doc, v.edit.doc);
  const keep = sameAsNew || (unrendered && sameCut(v.edit.doc, base));
  if (keep && cur.baseId === v.id) return;
  const doc = keep ? cur.doc : { ...v.edit.doc, fixes: cur.doc.fixes };
  const d = saveDraft(src, doc, { baseId: v.id, hash: v.edit.words_hash, ...(!keep && unrendered ? { stash: [...cur.stash.filter((s) => !covers(cur.doc, s)), cur.doc].slice(-10) } : {}) });
  say({ type: 'edit_updated', source_id: src.id, rev: d.rev });
}

/** 把某一版放到"成品"位置：预览、下载、保存到本机用的都是同一个文件。任何一步存不下，全部退回原样 */
function publishFinal(v, change = () => {}) {
  const finalPath = path.join(EDIT_DIR, 'final.mp4');
  const tmp = `${finalPath}.tmp`;
  const old = { final: session.final, versions: session.versions, versionIndex: session.versionIndex };
  const srcId = v.kind === 'source' ? v.id : v.edit?.source_id;
  const events = []; // 都存好了再通知界面
  let backup;
  try {
    fs.copyFileSync(v.path, tmp, fs.constants.COPYFILE_FICLONE); // Mac 上不占额外空间
    backup = backupFiles([libraryFile(), ...(srcId ? [draftFile(srcId)] : []), ...(v.explainer ? [path.join(projectDir(v.explainer), 'project.json')] : []), ...(v.codefilm ? ['project.json', 'index.html'].map((f) => path.join(codeFilmDir(v.codefilm), f)).filter((f) => fs.existsSync(path.dirname(f))) : [])]);
    change();
    session.final = { videoId: v.id, url: finalUrl(v.id), duration: v.duration };
    syncDraft(v, (e) => events.push(e)); // 文字稿页跟着切到这一版对应的剪辑稿
    // 先记下是哪一版再换文件：这时强退，重新打开会按记下的那一版补上文件，不会显示一版、导出另一版
    saveLibrary();
    fs.renameSync(tmp, finalPath);
  } catch (err) {
    console.error('定稿没有存下来:', err.message);
    Object.assign(session, old);
    fs.rmSync(tmp, { force: true });
    backup?.restore();
    throw Object.assign(new Error('成品没有存下来，可能是磁盘满了，腾出空间再试'), { status: 507, code: 'disk_full' });
  }
  backup.drop();
  events.forEach((e) => broadcast(e));
  broadcast({ type: 'final', ...session.final, versions: publicVersions() });
  return session.final;
}

/** 定稿：追加一个版本；如果之前撤销过，撤销掉的后续版本不再能恢复（访客定稿不能抹掉主人的版本） */
export function commitVersion(v) {
  if (!v.width || !v.height || v.isImage) throw new Error(`${v.id} 不是视频，不能定稿`);
  const final = publishFinal(v, () => {
    if (session.versions[session.versionIndex]?.videoId === v.id) return;
    session.versions = [...(session.guest ? session.versions : session.versions.slice(0, session.versionIndex + 1)), { videoId: v.id, label: labelOf(v), duration: v.duration, at: new Date().toISOString() }];
    session.versionIndex = session.versions.length - 1;
  });
  if (turn) remark();
  return final;
}

/** step = -1 回到上一版，+1 恢复下一版 */
export function moveVersion(step, { guest = false } = {}) {
  const target = session.versions[session.versionIndex + step];
  if (!target) throw Object.assign(new Error(step < 0 ? '已经是最早的一版了' : '已经是最新的一版了'), { status: 400, code: 'no_version' });
  const v = session.videos.get(target.videoId);
  if (!v || !fs.existsSync(v.path)) throw Object.assign(new Error('这一版的文件已经不在了'), { status: 410, code: 'version_missing' });
  const src = v.kind === 'source' ? v : session.videos.get(v.edit?.source_id);
  const was = src?.words ? loadDraft(src).doc.cutWords : [];
  publishFinal(v, () => {
    if (v.explainer && v.snapshot) restoreSnapshot(v.snapshot);
    if (v.codefilm && v.codefilmSnapshot) saveCodeFilm(v.codefilmSnapshot);
    session.versionIndex += step;
  });
  if (was.length) { // 退回自己删之前的那一版，也是撤回删除
    const now = new Set(loadDraft(src).doc.cutWords);
    const undo = was.filter((i) => !now.has(i));
    if (undo.length) noteKept(src, { undo }, guest);
  }
  noteForAgent(`用户点了${step < 0 ? '「上一版」' : '「下一版」'}，当前成品是 ${v.id}（${target.label}，${v.duration.toFixed(1)} 秒）。之后的修改以 ${v.id} 为准${v.explainer ? `，动画项目 ${v.explainer} 也已回到这一版` : ''}。${v.edit ? `这一版剪掉的是：${describeCuts(session.videos.get(v.edit.source_id), v.edit.doc) || '什么都没剪'}。再调剪辑用 trim_speech(source_id=${v.edit.source_id})，就是在 ${v.id} 上改。` : ''}`, guest);
  return session.final;
}

/** 一份剪辑稿剪掉了哪些内容（给 AI 看）。没剪返回空串 */
export function describeCuts(src, doc) {
  if (!src?.words?.length) return '';
  const cut = new Set(doc.cutWords);
  const words = withFixes(src.words, doc.fixes);
  const runs = [];
  src.words.forEach((w, i) => {
    if (!cut.has(i)) return;
    const last = runs[runs.length - 1];
    if (last && last.b === i - 1) last.b = i;
    else runs.push({ a: i, b: i });
  });
  const text = ({ a, b }) => {
    const t = [...joinTokens(words.slice(a, b + 1).map((w) => w.w))];
    return t.length > 30 ? `${t.slice(0, 14).join('')}…${t.slice(-12).join('')}` : t.join('');
  };
  const lines = runs.slice(0, 60).map((r) => `${src.words[r.a].s.toFixed(2)}–${src.words[r.b].e.toFixed(2)}「${text(r)}」`);
  if (runs.length > 60) lines.push(`等共 ${runs.length} 处`);
  const squeezed = doc.cutGaps.filter((i) => !cutSides(cut, i, src.words.length)).length; // 旁边的话也删了的不重复说
  if (squeezed) lines.push(`另外压缩了 ${squeezed} 处停顿`);
  const spans = doc.keepSpans || [];
  if (spans.length) lines.push(`特意留着的无人声画面：${spans.slice(0, 20).map((s) => `${s.start.toFixed(2)}–${s.end.toFixed(2)}`).join('、')}`);
  return lines.join('；');
}

export function noteForAgent(text, guest = session.guest) {
  // 访客的操作只告诉主人的 AI 成品换了，不带访客的内容
  if (guest) text = `演示链接的访客（不是用户本人）换了成品，当前成品是 ${session.final?.videoId}。用户没有另外说明时，先用 list_media 确认要改的是哪一条。`;
  session.agentNotes = [...session.agentNotes, text].slice(-6);
  sessionChanged();
}
/** 取出并清空备注，拼在用户消息前面。备注里有主人文字稿的原文，访客发消息时先留着 */
export function withAgentNotes(message) {
  if (!session.agentNotes.length || session.guest) return message;
  const notes = session.agentNotes.map((n) => `- ${n}`).join('\n');
  session.agentNotes = [];
  sessionChanged();
  return `[系统备注，用户在界面上直接做了这些操作：\n${notes}\n]\n\n${message}`;
}

async function renderWithRecipe(src, doc, recipe, onStatus, mark) {
  onStatus('剪辑中…');
  return stack(await cutByDoc(src, doc, mark), recipe, onStatus);
}

/**
 * AI 剪口播：第一次剪、之后再调都走这里。在这条素材当前的剪辑稿上改，
 * 用户手动改的、字幕、调色、动画卡片都原样保留。参数见 cleanup.js 的 editDoc
 */
export async function trimSource(src, opts = {}, { onStatus = () => {} } = {}) {
  if (src.kind !== 'source' || !src.words?.length) throw new Error(`${src.id} 没有文字稿，不能按文字剪`);
  const { doc, baseId } = loadDraft(src);
  const base = session.videos.get(baseId);
  const { doc: edited, warnings, held, autoGaps, keptPauses } = editDoc(doc, src.words, src.duration, await loudGapsOf(src), { ...opts, autoGaps: base?.edit?.auto_gaps || [], keptPauses: base?.edit?.kept_pauses || [] });
  const next = opts.review ? await opts.review(edited, doc) : edited; // 出片前通读一遍，改完再剪，只渲染一次
  const had = new Set(doc.cutWords);
  // added：这一次新删掉的词，供核对有没有误删
  const result = { removed: describeCuts(src, next), warnings, held, autoGaps, first: !baseId, before: base?.duration ?? src.duration, added: next.cutWords.filter((i) => !had.has(i)) };
  if (base?.edit && JSON.stringify(next) === JSON.stringify(normalizeDoc(base.edit.doc, src.words.length))) return { ...result, video: base, unchanged: true };
  // 用户自己删过、现在仍删着的词不用再请用户核对；加回来的就不再算，以后 AI 再删要重新问
  const was = new Set(base?.edit?.doc.cutWords || []);
  const now = new Set(next.cutWords);
  const userCut = [...new Set([...(base?.edit?.user_cut || []), ...doc.cutWords.filter((i) => !was.has(i))])].filter((i) => now.has(i));
  const video = await renderWithRecipe(src, next, recipeOf(base), onStatus, { user_cut: userCut, auto_gaps: autoGaps, kept_pauses: keptPauses });
  // 马上写回草稿：AI 接着再剪一次时，是在这次的结果上继续，而不是从头来
  saveDraft(src, next, { baseId: video.id });
  broadcast({ type: 'edit_updated', source_id: src.id, rev: loadDraft(src).rev });
  return { ...result, video };
}

/** 文字稿页"重新出片"：按草稿剪，再补回当前成品的调色和字幕。不调用模型 */
export async function renderDraft(src, { onStatus = () => {}, subtitle, subtitleStyle, dropCards = [] } = {}) {
  const { doc, baseId } = loadDraft(src);
  const base = session.videos.get(baseId);
  const recipe = recipeOf(base);
  if (subtitle === true && !recipe.subtitle) recipe.subtitle = {};
  if (subtitle === false) delete recipe.subtitle;
  if (recipe.subtitle && subtitleStyle) recipe.subtitle = switchStyle(recipe.subtitle, subtitleStyle);
  if (recipe.inserts) {
    const items = recipe.inserts.items.filter((c) => !dropCards.includes(c.id));
    if (items.length) recipe.inserts = { ...recipe.inserts, items };
    else delete recipe.inserts;
  }
  const v = await renderWithRecipe(src, doc, recipe, onStatus, { by: 'user', user_cut: doc.cutWords, auto_gaps: (base?.edit?.auto_gaps || []).filter((i) => doc.cutGaps.includes(i)), kept_pauses: (base?.edit?.kept_pauses || []).filter((i) => doc.keepGaps.includes(i)) });
  commitVersion(v); // 稿子在这里面跟着换到新成片；定稿没成就什么都不动，重试时调色、卡片、字幕都还在
  try { // 已经出片的那份不用再留在"可找回"里。这一步没存上不影响成品
    const cur = loadDraft(src);
    const left = cur.stash.filter((s) => !covers(doc, s));
    if (left.length < cur.stash.length) broadcast({ type: 'edit_updated', source_id: src.id, rev: saveDraft(src, cur.doc, { stash: left }).rev });
  } catch (err) { console.error('清理暂存稿失败:', err.message); }
  noteForAgent(`用户在「文字稿」页手动改了 ${src.id} 的剪辑并重新出片，当前成品是 ${v.id}（${v.duration.toFixed(1)} 秒）。用户这一版剪掉的是：${describeCuts(src, doc) || '什么都没剪'}。其余内容都是用户要保留的。之后加字幕、调色直接在 ${v.id} 上做；再调剪辑用 trim_speech(source_id=${src.id})，它就是在 ${v.id} 的剪辑上改，会保留用户的修改、字幕和调色。`);
  return v;
}

/** 当前成品的字幕文件（SRT，剪映 / PR 等都能导入）。published：只用出片当时的文字，不带之后还没出片的修改（给访客） */
export function finalSrt({ published = false } = {}) {
  const v = session.final && session.videos.get(session.final.videoId);
  if (!v) throw Object.assign(new Error('还没有成品，先让小剪剪一条'), { status: 400, code: 'no_final' });
  if (published && outside(v)) throw Object.assign(new Error('演示链接里不能下载这条成品的字幕'), { status: 403, code: 'forbidden' });
  let captions = [];
  if (v.codefilm && v.codefilmSnapshot?.narration) {
    const p = v.codefilmSnapshot;
    const t0 = 0.25;
    const dur = p.audioDur || Math.max(0.5, (p.duration || v.duration) - 1.2); // 旧项目没存配音长度，只能估
    captions.push(...captionChunks(p.narration, captionMax(v.height >= v.width)).map((c) => ({ text: c.text, s: t0 + c.start * dur, e: t0 + c.end * dur })));
  } else if (v.explainer) {
    for (const s of v.snapshot?.shots || []) {
      const t0 = s.start + s.audioStart;
      captions.push(...captionChunks(s.narration, captionMax(v.height >= v.width)).map((c) => ({ text: c.text, s: t0 + c.start * s.audioDur, e: t0 + c.end * s.audioDur })));
    }
  } else if (v.map || v.words?.length) {
    needWords(v, published);
    const used = v.recipe?.subtitle && v.sub_fixes;
    const fixesOf = used ? (src) => used[src.id] : published ? (src) => (v.edit?.source_id === src.id ? v.edit.doc.fixes : {}) : undefined;
    captions = buildCaptions(subtitleWords(v, fixesOf), { video_w: v.width, video_h: v.height, duration: v.duration, style: v.recipe?.subtitle });
  }
  if (!captions.length) throw Object.assign(new Error('这条成品没有识别到说话内容，没有字幕可以导出'), { status: 400, code: 'no_subtitle' });
  return toSrt(captions);
}
