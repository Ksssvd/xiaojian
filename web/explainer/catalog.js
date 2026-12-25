// 动画镜头模板目录：每个模板的用途和参数表。
// 浏览器（渲染页）和 Node（写稿提示词、参数校验、Jev 评测）共用这一份，保证三处说法一致。
//
// 参数类型：
//   text   字符串，max = 最多字数
//   number 数字，min/max
//   list   字符串数组，min/max = 条数，item = 每条最多字数
//   items  对象数组，min/max = 条数，fields = 每个字段的参数表
//   emoji  单个 emoji
//   image  用户导入的图片素材 ID（如 s3）

export const THEMES = {
  paper: '暖白纸感：米白底、墨黑字、陶土橙强调，衬线大标题。适合知识、观点、人文',
  night: '暗夜科技：近黑底、暖金细线强调。适合科技、AI、高端产品',
  clean: '简洁商务：纯白底、深灰字、品牌蓝强调。适合教程、产品介绍、职场',
  pop: '活泼撞色：明黄底、黑字、粉色强调，粗体。适合年轻化、种草、轻松话题',
};

export const TEMPLATES = [
  {
    id: 'title', name: '大标题',
    use: '开场点题或章节标题：一句话主题 + 可选副标题',
    params: {
      title: { type: 'text', max: 16, required: true },
      subtitle: { type: 'text', max: 24 },
      tag: { type: 'text', max: 8 },
    },
    example: { title: '30 秒看懂 AI 剪辑', subtitle: '不用学时间线也能出片', tag: '新手向' },
  },
  {
    id: 'question', name: '抛出问题',
    use: '用一个问题开场制造悬念，或引出下一部分',
    params: {
      question: { type: 'text', max: 30, required: true },
      hint: { type: 'text', max: 20 },
    },
    example: { question: '为什么你剪一条视频要两小时？', hint: '问题不在你' },
  },
  {
    id: 'big_number', name: '大数字',
    use: '突出一个关键数据：百分比、倍数、金额、数量',
    params: {
      value: { type: 'text', max: 8, required: true },
      label: { type: 'text', max: 20, required: true },
      note: { type: 'text', max: 24 },
    },
    example: { value: '80%', label: '的时间花在粗剪上', note: '来自创作者访谈' },
  },
  {
    id: 'bullets', name: '要点列表',
    use: '并列的 2–4 个要点、原因或特点',
    params: {
      heading: { type: 'text', max: 14, required: true },
      points: { type: 'list', min: 2, max: 4, item: 18, required: true },
    },
    example: { heading: '小剪能帮你做什么', points: ['自动剪掉嗯啊停顿', '一键加字幕', '一句话调色'] },
  },
  {
    id: 'steps', name: '步骤',
    use: '有先后顺序的操作步骤或流程，2–4 步',
    params: {
      heading: { type: 'text', max: 14, required: true },
      steps: { type: 'list', min: 2, max: 4, item: 12, required: true },
    },
    example: { heading: '三步出片', steps: ['拖入视频', '说一句话', '保存成片'] },
  },
  {
    id: 'compare', name: '左右对比',
    use: '两种方案、前后、新旧的对比',
    params: {
      left_title: { type: 'text', max: 6, required: true },
      left_points: { type: 'list', min: 1, max: 3, item: 10, required: true },
      right_title: { type: 'text', max: 6, required: true },
      right_points: { type: 'list', min: 1, max: 3, item: 10, required: true },
      verdict: { type: 'text', max: 16 },
    },
    example: {
      left_title: '手动剪', left_points: ['逐帧找停顿', '两小时一条'],
      right_title: '小剪', right_points: ['一句话搞定', '两分钟一条'], verdict: '省下 90% 时间',
    },
  },
  {
    id: 'quote', name: '金句',
    use: '一句值得记住的话、观点总结或引用',
    params: {
      quote: { type: 'text', max: 36, required: true },
      source: { type: 'text', max: 14 },
    },
    example: { quote: '工具的价值，是让人回到真正重要的事上。', source: '小剪团队' },
  },
  {
    id: 'keyword', name: '关键词',
    use: '强调一个核心概念词并一句话解释',
    params: {
      word: { type: 'text', max: 6, required: true },
      explain: { type: 'text', max: 24, required: true },
    },
    example: { word: '粗剪', explain: '先把废话和停顿去掉，留下骨架' },
  },
  {
    id: 'timeline', name: '时间线',
    use: '按时间发展的历程、版本演进，2–5 个节点',
    params: {
      heading: { type: 'text', max: 14 },
      events: {
        type: 'items', min: 2, max: 5, required: true,
        fields: { time: { type: 'text', max: 8, required: true }, text: { type: 'text', max: 14, required: true } },
      },
    },
    example: {
      heading: '剪辑工具的三代',
      events: [{ time: '2000s', text: '时间线手剪' }, { time: '2020s', text: '文字稿剪视频' }, { time: '现在', text: '一句话 AI 剪' }],
    },
  },
  {
    id: 'bar_chart', name: '柱状图',
    use: '2–5 个数值的大小比较',
    params: {
      heading: { type: 'text', max: 14, required: true },
      bars: {
        type: 'items', min: 2, max: 5, required: true,
        fields: { label: { type: 'text', max: 6, required: true }, value: { type: 'number', min: 0, required: true } },
      },
      unit: { type: 'text', max: 4 },
    },
    example: { heading: '剪一条视频要多久', bars: [{ label: '手动', value: 120 }, { label: '半自动', value: 40 }, { label: '小剪', value: 3 }], unit: '分钟' },
  },
  {
    id: 'ring', name: '百分比圆环',
    use: '一个比例或完成度，配一句说明',
    params: {
      percent: { type: 'number', min: 0, max: 100, required: true },
      label: { type: 'text', max: 16, required: true },
      note: { type: 'text', max: 20 },
    },
    example: { percent: 72, label: '的观众在前 3 秒划走', note: '开头决定完播率' },
  },
  {
    id: 'checklist', name: '清单打勾',
    use: '需要逐项确认的清单、注意事项、准备事项',
    params: {
      heading: { type: 'text', max: 14, required: true },
      items: { type: 'list', min: 2, max: 5, item: 14, required: true },
    },
    example: { heading: '发布前检查', items: ['开头 3 秒有钩子', '字幕没有错字', '结尾有引导'] },
  },
  {
    id: 'icon_grid', name: '图标宫格',
    use: '2–6 个并列的类别、场景或功能，每个配一个 emoji',
    params: {
      heading: { type: 'text', max: 14, required: true },
      tiles: {
        type: 'items', min: 2, max: 6, required: true,
        fields: { icon: { type: 'emoji', required: true }, label: { type: 'text', max: 8, required: true } },
      },
    },
    example: { heading: '适合这些视频', tiles: [{ icon: '🎙️', label: '口播' }, { icon: '📚', label: '知识' }, { icon: '🛍️', label: '种草' }, { icon: '🎓', label: '课程' }] },
  },
  {
    id: 'chat', name: '对话气泡',
    use: '模拟用户和 AI / 两个人的一问一答，2–4 条',
    params: {
      messages: {
        type: 'items', min: 2, max: 4, required: true,
        fields: { who: { type: 'text', max: 4, required: true }, text: { type: 'text', max: 30, required: true } },
      },
    },
    example: { messages: [{ who: '我', text: '帮我剪掉废话，加字幕' }, { who: 'AI', text: '好的，两分钟后给你成片' }] },
  },
  {
    id: 'myth_fact', name: '误区与真相',
    use: '纠正一个常见误解：先说误区，再给真相',
    params: {
      myth: { type: 'text', max: 24, required: true },
      fact: { type: 'text', max: 24, required: true },
    },
    example: { myth: 'AI 剪辑都很假', fact: '好的 AI 只帮你删废话，内容还是你的' },
  },
  {
    id: 'flow', name: '流程箭头',
    use: '因果链或数据流向：A → B → C，2–4 个节点',
    params: {
      heading: { type: 'text', max: 14 },
      nodes: { type: 'list', min: 2, max: 4, item: 8, required: true },
    },
    example: { heading: '小剪怎么工作', nodes: ['听懂语音', '找出废话', '自动剪辑'] },
  },
  {
    id: 'ranking', name: '排行榜',
    use: '有名次的 3–5 项排名、推荐顺序',
    params: {
      heading: { type: 'text', max: 14, required: true },
      items: { type: 'list', min: 3, max: 5, item: 12, required: true },
    },
    example: { heading: '最耗时的剪辑环节', items: ['去停顿', '对字幕', '调色'] },
  },
  {
    id: 'definition', name: '名词解释',
    use: '解释一个专业名词：名词 + 定义 + 可选例子',
    params: {
      term: { type: 'text', max: 8, required: true },
      definition: { type: 'text', max: 40, required: true },
      example: { type: 'text', max: 24 },
    },
    example: { term: '转写', definition: '把视频里说的话变成文字，每个字都带时间', example: '“嗯”在第 3.2 秒' },
  },
  {
    id: 'image_focus', name: '图片展示',
    use: '展示用户提供的一张图片（截图、产品图）并配说明。用户没有提供图片时不要用',
    params: {
      image: { type: 'image', required: true },
      caption: { type: 'text', max: 20, required: true },
    },
    example: { image: 's1', caption: '这是小剪的主界面' },
  },
  {
    id: 'ending', name: '结尾',
    use: '最后一个镜头：总结一句 + 行动引导',
    params: {
      headline: { type: 'text', max: 14, required: true },
      cta: { type: 'text', max: 16 },
      handle: { type: 'text', max: 16 },
    },
    example: { headline: '剪辑交给小剪', cta: '关注我，看更多 AI 工具', handle: '@小剪' },
  },
];

export const TEMPLATE_IDS = TEMPLATES.map((t) => t.id);
export const getTemplate = (id) => TEMPLATES.find((t) => t.id === id);
