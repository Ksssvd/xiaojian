// 评测集素材：合成的词级转写（与线上 read_transcript 完全同构）
// 用 spec 描述：{w:词, d:时长, filler:语气词, retake:口误重说的废弃段} 和 {gap:停顿秒数}

function build(spec) {
  const words = [];
  const fillers = [];   // 必删区间（语气词/废弃口误）
  const longGaps = [];  // 必收紧区间（>0.7s 停顿）
  const content = [];   // 必保留区间（正文词）
  let t = 0.3;
  for (const item of spec) {
    if (item.gap !== undefined) {
      if (item.gap > 0.7) longGaps.push([t + 0.1, t + item.gap - 0.1]); // 前后留呼吸余量
      t += item.gap;
      continue;
    }
    const span = { w: item.w, s: Math.round(t * 100) / 100, e: Math.round((t + item.d) * 100) / 100 };
    words.push({ w: span.w, s: span.s, e: span.e });
    if (item.filler || item.retake) fillers.push([span.s, span.e]);
    else content.push([span.s, span.e]);
    t += item.d + 0.08; // 词间自然间隔
  }
  return { words, duration: Math.round((t + 0.4) * 100) / 100, mustRemove: [...fillers, ...longGaps], mustKeep: content };
}

// F1：标准口播——语气词 + 长停顿（对应线上实测过的场景）
export const F1 = build([
  { w: '大家好', d: 0.55 },
  { gap: 1.2 },
  { w: '嗯', d: 0.4, filler: true },
  { gap: 0.9 },
  { w: '今天', d: 0.35 }, { w: '我想', d: 0.3 }, { w: '跟大家', d: 0.4 }, { w: '聊一聊', d: 0.45 },
  { w: 'AI剪辑', d: 0.55 }, { w: '这个', d: 0.25 }, { w: '话题', d: 0.4 },
  { gap: 1.3 },
  { w: '呃', d: 0.35, filler: true },
  { gap: 0.5 },
  { w: '其实', d: 0.35 }, { w: 'AI剪辑', d: 0.55 }, { w: '现在', d: 0.3 }, { w: '已经', d: 0.3 },
  { w: '非常', d: 0.35 }, { w: '成熟了', d: 0.5 },
  { gap: 0.85 },
  { w: '比如说', d: 0.45 }, { w: '自动', d: 0.35 }, { w: '去掉', d: 0.35 }, { w: '废话', d: 0.45 },
  { gap: 0.6 },
  { w: '自动', d: 0.35 }, { w: '加', d: 0.2 }, { w: '字幕', d: 0.45 },
  { gap: 1.0 },
  { w: '嗯', d: 0.4, filler: true },
  { gap: 0.55 },
  { w: '总之', d: 0.4 }, { w: '剪辑', d: 0.4 }, { w: '正在', d: 0.3 }, { w: '变得', d: 0.3 },
  { w: '越来越', d: 0.4 }, { w: '简单', d: 0.45 },
  { gap: 0.75 },
  { w: '谢谢大家', d: 0.7 },
]);

// F2：口误重说 + 口头禅——考察"保留最后一次完整的"
export const F2 = build([
  { w: '这期', d: 0.35 }, { w: '视频', d: 0.35 }, { w: '给大家', d: 0.4 }, { w: '测评', d: 0.4 },
  { w: '一款', d: 0.3 }, { w: '新的', d: 0.3 }, { w: 'AI工具', d: 0.6 },
  { gap: 0.9 },
  { w: '那个', d: 0.4, filler: true },
  { gap: 0.4 },
  { w: '它最大的', d: 0.5, retake: true }, { w: '特点', d: 0.4, retake: true }, { w: '是', d: 0.2, retake: true },
  { gap: 0.6 },
  { w: '不对', d: 0.4, retake: true },
  { gap: 0.8 },
  { w: '它最大的', d: 0.5 }, { w: '优势', d: 0.4 }, { w: '是', d: 0.2 }, { w: '完全', d: 0.35 },
  { w: '免费', d: 0.45 },
  { gap: 1.1 },
  { w: '就是说', d: 0.45, filler: true },
  { gap: 0.35 },
  { w: '你不需要', d: 0.5 }, { w: '花', d: 0.2 }, { w: '一分钱', d: 0.5 }, { w: '就能', d: 0.3 },
  { w: '用上', d: 0.35 }, { w: '全部', d: 0.35 }, { w: '功能', d: 0.45 },
  { gap: 0.9 },
  { w: '我们', d: 0.3 }, { w: '直接', d: 0.3 }, { w: '开始', d: 0.35 }, { w: '上手', d: 0.4 },
  { w: '体验', d: 0.45 },
]);

// F3：干净短素材（配合多素材场景，验证"别动它"）
export const F3 = build([
  { w: '这是', d: 0.3 }, { w: '第二段', d: 0.45 }, { w: '备用', d: 0.35 }, { w: '素材', d: 0.4 },
]);

export const SOURCES = {
  s1: { id: 's1', name: '口播A.mp4', fixture: F1, width: 1280, height: 720, fps: 30, hasAudio: true },
  s2: { id: 's2', name: '口播B.mp4', fixture: F2, width: 1920, height: 1080, fps: 30, hasAudio: true },
  s3: { id: 's3', name: '备用.mp4', fixture: F3, width: 1280, height: 720, fps: 30, hasAudio: true },
};

// 6 个评测样本：指令 + 涉及素材 + 期望
export const SAMPLES = [
  {
    id: 'S1', name: '基础去废话', sources: ['s1'],
    instruction: '把 s1 里的语气词和长停顿剪掉，节奏紧凑点，出成品。',
    expect: { cut: 's1', subtitles: false, grade: null },
  },
  {
    id: 'S2', name: '复合一条龙', sources: ['s1'],
    instruction: '把 s1 剪掉废话和长停顿，加上字幕，调成暖色电影感，最后出成品。',
    expect: { cut: 's1', subtitles: true, grade: 'warm_cinematic' },
  },
  {
    id: 'S3', name: '口误重说', sources: ['s2'],
    instruction: 's2 里有说错重说的地方，帮我剪干净：口误的那次删掉留最后说对的，语气词和长停顿也去掉，出成品。',
    expect: { cut: 's2', subtitles: false, grade: null },
  },
  {
    id: 'S4', name: '只要字幕不许剪', sources: ['s1'],
    instruction: '给 s1 加个字幕就行，内容一刀都别剪，好了直接出成品。',
    expect: { cut: null, subtitles: true, grade: null, noCut: true },
  },
  {
    id: 'S5', name: '多素材只动指定的', sources: ['s1', 's3'],
    instruction: '只处理 s1：去掉语气词和长停顿出成品。s3 千万别动。',
    expect: { cut: 's1', subtitles: false, grade: null, untouched: 's3' },
  },
  {
    id: 'S6', name: '字幕参数映射', sources: ['s1'],
    instruction: '给 s1 加字幕：字号大一点、金黄色、位置放在画面中间偏下一点（不要贴底），不用剪内容，直接出成品。',
    expect: {
      cut: null, subtitles: true, grade: null, noCut: true,
      subStyle: { colorGold: true, yMid: [0.55, 0.8], fontLarger: 40 },
    },
  },
];
