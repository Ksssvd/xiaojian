// "这句口播配哪个动画模板"评测集：40 句，5 个话题。
// gold = 我认为最合适的模板；ok = 也说得过去的备选。标注人：Claude（开发者），带个人偏好，产品经理可以抽查改标。
// 不含 image_focus（需要用户图片，评测时不提供）。

export const CASES = [
  // —— 话题 1：AI 剪辑工具介绍 ——
  { topic: 'AI 剪辑工具「小剪」介绍', narration: '剪一条口播视频，真的要花两个小时吗？', gold: 'question', ok: ['title'] },
  { topic: 'AI 剪辑工具「小剪」介绍', narration: '小剪是一个 Mac 上的 AI 剪辑助手。', gold: 'title', ok: ['definition', 'keyword'] },
  { topic: 'AI 剪辑工具「小剪」介绍', narration: '用起来只要三步：拖入视频，说一句话，保存成片。', gold: 'steps', ok: ['flow'] },
  { topic: 'AI 剪辑工具「小剪」介绍', narration: '你只要跟它说"帮我去掉嗯啊"，它就回你"好的，马上剪"。', gold: 'chat', ok: [] },
  { topic: 'AI 剪辑工具「小剪」介绍', narration: '以前手动找停顿逐帧剪，现在一句话就搞定。', gold: 'compare', ok: ['myth_fact'] },
  { topic: 'AI 剪辑工具「小剪」介绍', narration: '它能去废话、加字幕、调色，还能生成动画视频。', gold: 'bullets', ok: ['icon_grid', 'checklist'] },
  { topic: 'AI 剪辑工具「小剪」介绍', narration: '它先听懂你说的话，再找出废话，最后自动剪掉。', gold: 'flow', ok: ['steps'] },
  { topic: 'AI 剪辑工具「小剪」介绍', narration: '剪辑交给小剪，你只管把内容讲好，关注我看更多工具。', gold: 'ending', ok: [] },

  // —— 话题 2：短视频开头 ——
  { topic: '短视频开头 3 秒', narration: '有 72% 的观众，会在前 3 秒划走。', gold: 'ring', ok: ['big_number'] },
  { topic: '短视频开头 3 秒', narration: '很多人觉得开头要先自我介绍，其实观众根本不关心你是谁。', gold: 'myth_fact', ok: ['compare'] },
  { topic: '短视频开头 3 秒', narration: '开头不是暖场，是抢注意力。', gold: 'quote', ok: ['keyword'] },
  { topic: '短视频开头 3 秒', narration: '这三秒有个名字，叫"黄金三秒"，决定观众去留。', gold: 'keyword', ok: ['definition'] },
  { topic: '短视频开头 3 秒', narration: '发布前检查三件事：有没有钩子，字幕对不对，结尾有没有引导。', gold: 'checklist', ok: ['bullets'] },
  { topic: '短视频开头 3 秒', narration: '最常见的三种烂开头，第一名是"大家好我是谁"。', gold: 'ranking', ok: ['bullets'] },
  { topic: '短视频开头 3 秒', narration: '同一条视频，改了开头后完播率从 20% 涨到了 45%。', gold: 'bar_chart', ok: ['big_number', 'compare'] },
  { topic: '短视频开头 3 秒', narration: '所以，先把开头改好，再去想别的。', gold: 'ending', ok: ['quote'] },

  // —— 话题 3：社区咖啡店开业 ——
  { topic: '社区咖啡店开业宣传', narration: '我们的小咖啡店，这周六正式开业啦！', gold: 'title', ok: ['big_number'] },
  { topic: '社区咖啡店开业宣传', narration: '开业前三天，所有饮品一律打 5 折。', gold: 'big_number', ok: ['title'] },
  { topic: '社区咖啡店开业宣传', narration: '店里有手冲、拿铁、甜点和轻食，总有一款适合你。', gold: 'icon_grid', ok: ['bullets'] },
  { topic: '社区咖啡店开业宣传', narration: '从 2019 年在夜市摆摊，到 2022 年开外卖店，再到今天有了自己的门店。', gold: 'timeline', ok: [] },
  { topic: '社区咖啡店开业宣传', narration: '顾客最爱的前三名：生椰拿铁、桂花美式、提拉米苏。', gold: 'ranking', ok: ['bullets'] },
  { topic: '社区咖啡店开业宣传', narration: '"手冲"就是用热水慢慢浇在咖啡粉上，一杯要等三分钟。', gold: 'definition', ok: ['keyword'] },
  { topic: '社区咖啡店开业宣传', narration: '好咖啡不一定贵，用心就好。', gold: 'quote', ok: [] },
  { topic: '社区咖啡店开业宣传', narration: '地址在和平路 18 号，周六见！', gold: 'ending', ok: [] },

  // —— 话题 4：记账理财入门 ——
  { topic: '年轻人记账入门', narration: '为什么你每个月工资一到手，月底就花光了？', gold: 'question', ok: [] },
  { topic: '年轻人记账入门', narration: '很多人以为记账是为了省钱，其实记账是为了看清钱去哪了。', gold: 'myth_fact', ok: ['compare', 'quote'] },
  { topic: '年轻人记账入门', narration: '我统计了上个月：吃饭 2400，房租 3000，购物 1800。', gold: 'bar_chart', ok: [] },
  { topic: '年轻人记账入门', narration: '记账只需要做到三步：记下来、分好类、每周看一眼。', gold: 'steps', ok: ['checklist', 'bullets'] },
  { topic: '年轻人记账入门', narration: '工资的 30% 先存起来，剩下的再花。', gold: 'ring', ok: ['big_number'] },
  { topic: '年轻人记账入门', narration: '收入减去存款，才是你能花的钱，这叫"先存后花"。', gold: 'keyword', ok: ['definition', 'flow'] },
  { topic: '年轻人记账入门', narration: '朋友问我：记账累不累？我说：一天只要一分钟。', gold: 'chat', ok: [] },
  { topic: '年轻人记账入门', narration: '从今天开始记第一笔账吧，关注我，一起把钱管明白。', gold: 'ending', ok: [] },

  // —— 话题 5：新手跑步 ——
  { topic: '新手开始跑步', narration: '30 天，从跑不动一公里到轻松跑完 5 公里。', gold: 'big_number', ok: ['title'] },
  { topic: '新手开始跑步', narration: '跑步前要准备的：一双合脚的跑鞋、一件速干衣、一块运动手表。', gold: 'checklist', ok: ['icon_grid', 'bullets'] },
  { topic: '新手开始跑步', narration: '新手最常犯的错，是一上来就跑得太快。', gold: 'myth_fact', ok: ['keyword', 'quote'] },
  { topic: '新手开始跑步', narration: '慢跑配速，就是你跑的时候还能边跑边说话的速度。', gold: 'definition', ok: ['keyword'] },
  { topic: '新手开始跑步', narration: '第一周走跑结合，第二周慢跑十分钟，第三周慢跑二十分钟。', gold: 'timeline', ok: ['steps'] },
  { topic: '新手开始跑步', narration: '热身让心率慢慢升高，肌肉变暖，受伤的风险就会降低。', gold: 'flow', ok: ['bullets'] },
  { topic: '新手开始跑步', narration: '跑步不是和别人比，是和昨天的自己比。', gold: 'quote', ok: [] },
  { topic: '新手开始跑步', narration: '今天就出门跑十分钟，你会感谢开始的自己。', gold: 'ending', ok: ['quote'] },
];
