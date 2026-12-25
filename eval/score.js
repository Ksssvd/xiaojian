// 评分器：对一次评测运行的记录（工具调用序列 + 文本回复）按五维标准打分（满分 100）
// C1 工具调用规范性 15 | C2 剪辑决策质量 40 | C3 流程完备性 20 | C4 指令遵循 15 | C5 沟通质量 10

function overlap(a, b) {
  return Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));
}

function spanLen(s) { return s[1] - s[0]; }

/** 保留片段对"必删/必留区间"的覆盖率 */
function coverage(zones, segments) {
  let total = 0, covered = 0;
  for (const z of zones) {
    total += spanLen(z);
    for (const seg of segments) covered += overlap(z, [seg.start, seg.end]);
  }
  return total === 0 ? 1 : covered / total;
}

/** 切点是否落在正文词内部（留 0.03s 容差） */
function badBoundaries(segments, contentWords) {
  let bad = 0;
  for (const seg of segments) {
    for (const b of [seg.start, seg.end]) {
      if (contentWords.some(([s, e]) => b > s + 0.03 && b < e - 0.03)) { bad++; break; }
    }
  }
  return bad;
}

export function scoreRun(sample, sources, run) {
  const r = { C1: 0, C2: 0, C3: 0, C4: 0, C5: 0, notes: [] };
  const calls = run.calls; // [{name, args, error?}]
  const isCut = (c) => c.name === 'cut_and_concat' || c.name === 'trim_speech';
  const cuts = calls.filter((c) => isCut(c) && !c.error);
  const lastCut = cuts[cuts.length - 1];

  // ---------- C1 规范性（15）：验证类报错每次 -5 ----------
  const errs = calls.filter((c) => c.error).length;
  r.C1 = Math.max(0, 15 - errs * 5);
  if (errs) r.notes.push(`工具报错 ${errs} 次`);

  // ---------- C2 决策质量（40） ----------
  if (sample.expect.noCut) {
    // 不许剪的样本：没剪 = 满分
    r.C2 = cuts.length === 0 ? 40 : 0;
    if (cuts.length) r.notes.push('用户禁止剪辑但执行了剪辑');
  } else if (!lastCut) {
    r.C2 = 0;
    r.notes.push('未执行剪辑');
  } else {
    const fx = sources[sample.expect.cut].fixture;
    const segs = (lastCut.segments || lastCut.args.segments || []).filter((s) => s.source_id === sample.expect.cut);
    const removeRate = 1 - coverage(fx.mustRemove, segs); // 必删区间被删除的比例
    const keepRate = coverage(fx.mustKeep, segs);          // 正文被保留的比例
    const bad = badBoundaries(segs, fx.mustKeep);
    const boundaryScore = Math.max(0, 8 - bad * 3);
    r.C2 = Math.round(removeRate * 20 + keepRate * 12 + boundaryScore);
    r.detail = { removeRate: +removeRate.toFixed(3), keepRate: +keepRate.toFixed(3), badBoundaries: bad };
    if (removeRate < 0.8) r.notes.push(`废话/停顿只删了 ${(removeRate * 100).toFixed(0)}%`);
    if (keepRate < 0.95) r.notes.push(`正文丢失 ${((1 - keepRate) * 100).toFixed(1)}%`);
    if (bad) r.notes.push(`${bad} 个切点切在词中间`);
  }

  // ---------- C3 流程完备性（20） ----------
  const names = calls.filter((c) => !c.error).map((c) => (isCut(c) ? 'cut_and_concat' : c.name));
  const readBeforeCut = !cuts.length || names.indexOf('read_transcript') !== -1 &&
    names.indexOf('read_transcript') < names.indexOf('cut_and_concat');
  if (readBeforeCut) r.C3 += 5; else r.notes.push('没读文字稿就剪');
  // 产物链是否正确：每个后续工具的 video_id 都指向已存在的产物或素材
  const known = new Set(Object.keys(sources));
  let chainOk = true;
  for (const c of calls) {
    if (c.error) continue;
    if (c.result?.video_id) known.add(c.result.video_id);
    if (['burn_subtitles', 'color_grade', 'set_final'].includes(c.name) && !known.has(c.args.video_id)) chainOk = false;
  }
  if (chainOk) r.C3 += 5; else r.notes.push('产物 ID 链断裂（引用了不存在的视频）');
  const final = calls.filter((c) => c.name === 'set_final' && !c.error).pop();
  if (final) {
    r.C3 += 5;
    // 定稿的应是"最后一个产物"
    const lastArtifact = [...known].pop();
    if (final.args.video_id === lastArtifact || (!cuts.length && known.has(final.args.video_id))) r.C3 += 5;
    else r.notes.push(`定稿对象 ${final.args.video_id} 不是最新产物 ${lastArtifact}`);
  } else r.notes.push('没有调用 set_final 定稿');

  // ---------- C4 指令遵循（15） ----------
  let c4 = 15;
  const exp = sample.expect;
  const subbed = calls.some((c) => c.name === 'burn_subtitles' && !c.error);
  if (exp.subtitles && !subbed) { c4 -= 6; r.notes.push('要求加字幕但没加'); }
  if (!exp.subtitles && !exp.subStyle && subbed) { c4 -= 3; r.notes.push('未要求字幕但加了'); }
  const graded = calls.find((c) => c.name === 'color_grade' && !c.error);
  if (exp.grade && (!graded || (graded.args.preset || 'warm_cinematic') !== exp.grade)) { c4 -= 6; r.notes.push('调色缺失或预设不符'); }
  if (!exp.grade && graded) { c4 -= 3; r.notes.push('未要求调色但调了'); }
  if (exp.untouched) {
    const touched = calls.some((c) => JSON.stringify(c.args || {}).includes(`"${exp.untouched}"`) && c.name !== 'read_transcript' && c.name !== 'list_media');
    if (touched) { c4 -= 8; r.notes.push(`动了用户禁止的素材 ${exp.untouched}`); }
  }
  if (exp.subStyle) {
    const st = calls.filter((c) => c.name === 'burn_subtitles' && !c.error).pop()?.args || {};
    const gold = /^#?(FFD700|FFC125|FFB90F|F0C420|E6B800|FFCC00|D4AF37|FFA500|FFDF00)/i.test(st.color || '');
    if (!gold) { c4 -= 3; r.notes.push(`字幕颜色 ${st.color || '未传'} 非金黄色系`); }
    if (!(st.y_ratio >= exp.subStyle.yMid[0] && st.y_ratio <= exp.subStyle.yMid[1])) { c4 -= 3; r.notes.push(`y_ratio=${st.y_ratio ?? '未传'} 不在中下位置`); }
    if (!(st.font_size > exp.subStyle.fontLarger)) { c4 -= 2; r.notes.push(`font_size=${st.font_size ?? '未传'} 未加大`); }
  }
  r.C4 = Math.max(0, c4);

  // ---------- C5 沟通质量（10） ----------
  const text = run.text || '';
  if (/[一-鿿]/.test(text) && (text.match(/[一-鿿]/g) || []).length > text.length * 0.25) r.C5 += 3;
  else r.notes.push('回复非中文为主');
  if (run.textBeforeFirstTool && run.textBeforeFirstTool.length >= 10) r.C5 += 3; else r.notes.push('动手前没说明计划');
  if (/(秒|时长|s)/.test(text.slice(-400))) r.C5 += 2;
  if (text.length > 30 && text.length < 3000) r.C5 += 2;

  r.total = r.C1 + r.C2 + r.C3 + r.C4 + r.C5;
  return r;
}
