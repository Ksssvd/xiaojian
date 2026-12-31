// 写口播稿 + 分镜：一次模型调用输出结构化 JSON，代码校验修正；结构不对重写 1 次。
import { TEMPLATES, THEMES, getTemplate } from '../../web/explainer/catalog.js';
import { chat } from './llm.js';
import { LEAD_IN, TAIL, END_HOLD } from './timeline.js';
import { normalizeStoryboard, extractJson, checkParams, guardFacts, cleanNarration, MIN_SHOTS, MAX_SHOTS, NARRATION_MAX } from './validate.js';

// 中文配音实测约每秒 5 个字（qwen-audio-3.1-tts-flash 女声、男声）
export const CHARS_PER_SEC = 5;

function describeParams(params) {
  return Object.entries(params).map(([k, s]) => {
    const req = s.required ? '必填' : '选填';
    if (s.type === 'text') return `${k}(文字≤${s.max}字,${req})`;
    if (s.type === 'number') return `${k}(数字,${req})`;
    if (s.type === 'emoji') return `${k}(一个emoji,${req})`;
    if (s.type === 'image') return `${k}(图片素材ID,${req})`;
    if (s.type === 'list') return `${k}(${s.min}–${s.max}条文字,每条≤${s.item}字,${req})`;
    if (s.type === 'items') return `${k}(${s.min}–${s.max}项,每项{${Object.entries(s.fields).map(([fk, fs]) => `${fk}${fs.max ? `≤${fs.max}字` : ''}`).join(',')}},${req})`;
    return k;
  }).join('；');
}

export function catalogText({ withImages, except = [], only }) {
  return TEMPLATES.filter((t) => (withImages || t.id !== 'image_focus') && !except.includes(t.id) && (!only || t.id === only))
    .map((t) => `- ${t.id}「${t.name}」：${t.use}\n  参数：${describeParams(t.params)}\n  例：${JSON.stringify(t.example)}`)
    .join('\n');
}

export const STORYBOARD_SYSTEM = `你是"小剪"的动画讲解视频编导。按用户主题写口播稿，并为每句选模板、填参数。

## 输出格式（只输出 JSON）
{"title":"视频标题","theme":"主题名","shots":[{"narration":"这一句口播","template":"模板id","params":{...}}]}

## 创作准则
- 口播：每镜头一句，${Math.round(NARRATION_MAX * 0.6)}–${NARRATION_MAX} 字，口语短句。首句前 3 秒直接抛钩子（反常识 / 痛点 / 核心结果，不要用“大家好今天来介绍”式寒暄开场）；末句给明确结论或行动引导；严禁编造需求里没给的数据、百分比、出处与账号，不照搬模板示例里的数字和文案。
- 画面（反 PPT 节奏）：只提炼短关键词或结构化对照，绝不整句照抄口播；首镜用 title / question / big_number，末镜用 ending；中段交替使用对比、步骤、误区真相、流程、柱状图、圆环、对话等有视觉变化的模板，避免连续多镜只用纯文字列表或金句，禁止连续 3 镜重复同一模板，整片尽量用 4 种以上模板。

## 可用主题
${Object.entries(THEMES).map(([k, v]) => `- ${k}：${v}`).join('\n')}`;

/** 口播字数预算：时长要扣掉每个镜头开口前、说完后的停顿和结尾停留，剩下的才是说话时间 */
export function narrationBudget(seconds) {
  const shots = Math.min(MAX_SHOTS, Math.max(MIN_SHOTS, Math.round(seconds / 4.5)));
  const talk = Math.max(seconds * 0.6, seconds - shots * (LEAD_IN + TAIL) - END_HOLD);
  return { shots, chars: Math.round(talk * CHARS_PER_SEC) };
}

function userPrompt({ brief, seconds, aspect, images, theme }) {
  const { shots, chars: totalChars } = narrationBudget(seconds);
  return [
    `## 需求\n${brief}`,
    `## 规格\n- 时长约 ${seconds} 秒：口播总字数约 ${totalChars} 字，${shots} 个镜头左右（${MIN_SHOTS}–${MAX_SHOTS} 个）`,
    `- 画幅 ${aspect === '16:9' ? '横屏 16:9' : '竖屏 9:16'}`,
    theme ? `- 主题指定为 ${theme}` : '- 主题按内容气质从可用主题里选一个',
    images.length
      ? `- 用户提供了图片素材：${images.map((i) => `${i.id}（${i.name}）`).join('、')}，合适的地方用 image_focus 展示`
      : '- 用户没有提供图片，不要用 image_focus',
    `## 模板目录\n${catalogText({ withImages: images.length > 0 })}`,
  ].join('\n');
}

/**
 * 生成分镜。返回 { storyboard, fixes, usage: [{model, usage, cost, ms}] }
 */
export async function planStoryboard({ brief, seconds = 30, aspect = '9:16', images = [], theme, signal }) {
  const messages = [
    { role: 'system', content: STORYBOARD_SYSTEM },
    { role: 'user', content: userPrompt({ brief, seconds, aspect, images, theme }) },
  ];
  const calls = [];
  const budget = narrationBudget(seconds).chars;
  let tooLong = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await chat({ messages, json: true, temperature: 0.6, timeoutMs: 120_000, signal });
    calls.push({ model: r.model, usage: r.usage, cost: r.cost, ms: r.ms });
    const raw = extractJson(r.text);
    const result = raw ? normalizeStoryboard(raw, { images: images.map((i) => i.id), aspect, brief }) : { ok: false, errors: ['回复不是 JSON'] };
    if (result.ok) {
      if (theme && THEMES[theme]) result.storyboard.theme = theme;
      const chars = result.storyboard.shots.reduce((n, sh) => n + [...sh.narration].length, 0);
      // 口播明显超出预算（35% 以上）才让模型缩写一次，避免正常语速波动触发多余重试
      if (chars > budget * 1.35 && attempt === 0) {
        tooLong = result;
        messages.push({ role: 'assistant', content: r.text.slice(0, 6000) });
        messages.push({ role: 'user', content: `口播一共 ${chars} 字，加上镜头间的停顿会明显超过要求的 ${seconds} 秒。请把口播总字数压到 ${budget} 字以内（可以删掉不重要的镜头），重新输出完整 JSON。` });
        continue;
      }
      if (chars > budget * 1.35) result.fixes.push(`口播 ${chars} 字，比 ${seconds} 秒的预算多，成片会偏长`);
      return { storyboard: result.storyboard, fixes: result.fixes, calls };
    }
    if (tooLong) return { storyboard: tooLong.storyboard, fixes: [...tooLong.fixes, '缩写失败，用了第一版口播（成片会偏长）'], calls };
    // 结构问题：把错误告诉模型重写一次
    messages.push({ role: 'assistant', content: r.text.slice(0, 4000) });
    messages.push({ role: 'user', content: `上面的输出有问题：${result.errors.join('；')}。请按格式重新输出完整 JSON。` });
  }
  throw new Error('分镜生成失败：模型两次都没按格式输出，请换个说法再试');
}

/** 改模板但没给参数时，让模型只为这一个镜头填参数 */
export async function fillShotParams({ narration, template, images = [], sourceText = '', signal }) {
  const tpl = getTemplate(template);
  if (!tpl) throw new Error(`没有「${template}」这个模板`);
  const r = await chat({
    json: true,
    temperature: 0.4,
    signal,
    messages: [
      { role: 'system', content: '你为动画镜头模板填参数。只输出 JSON 对象（就是 params 本身），严格遵守字数上限，画面文字是口播的提炼。' },
      { role: 'user', content: `模板：${tpl.id}「${tpl.name}」：${tpl.use}\n参数：${describeParams(tpl.params)}\n例：${JSON.stringify(tpl.example)}\n${images.length ? `可用图片：${images.map((i) => i.id).join('、')}\n` : ''}这一句口播：${cleanNarration(narration)}` },
    ],
  });
  const fixes = [];
  let params = checkParams(template, extractJson(r.text), '参数', fixes, { images: images.map((i) => i.id) });
  if (params) params = guardFacts(template, params, `${sourceText}\n${narration}`, '参数', fixes);
  const call = { model: r.model, usage: r.usage, cost: r.cost, ms: r.ms };
  if (!params) throw Object.assign(new Error(`没能为「${tpl.name}」生成合格的参数，换个模板试试`), { badParams: true, call });
  return { params, fixes, call };
}
