// 分镜校验与修正：模型给的分镜按模板参数表逐项检查。
// 原则（手册"格式约束三件套"）：能修的就修并记一笔"修正"，只有结构性问题才算错误、触发重试。
import { TEMPLATES, THEMES, getTemplate } from '../../web/explainer/catalog.js';

export const MIN_SHOTS = 2;
export const MAX_SHOTS = 24;
export const NARRATION_MAX = 40;

const cut = (s, n) => [...String(s)].slice(0, n).join('');
const len = (s) => [...String(s)].length;

// 只去掉明显是导演备注/提示音的括号，保留正常正文解释（如"AI（人工智能）"）
// 整个括号就是一个提示词（"（停顿）""（停顿 2 秒）"），或提示词后面跟冒号（"（画面：城市夜景）"）才算；停顿、镜头、配乐也认"停顿两秒""镜头拉近""配乐渐强"这类固定说法；"（提示词）""（镜头别晃）"是正文
const STAGE_NOTE_RE = /[（(]\s*(?:(?:注释|注|备注|画面|镜头|配乐|音效|停顿|旁白|字幕|提示|轻笑|大笑|笑|停|BGM|bgm)(?:\s*[\d.]+\s*秒|\s*[:：][^）)]{0,40})?|停顿?\s*(?:[\d.]+|[一二两三四五六七八九十半几]+)\s*(?:秒钟?|拍)|停顿?(?:一下|一会儿?|片刻)|镜头(?:拉近|拉远|推近|推进|切换|转场|特写)|(?:配乐|音乐|音效|BGM|bgm)(?:渐强|渐弱|渐起|响起|淡入|淡出|停))?\s*[）)]/g;

/** 口播稿清洗：去掉不该念出来的符号（链接、舞台提示括号、markdown），保留正文括号解释 */
export function cleanNarration(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*#`>_~]/g, '')
    .replace(STAGE_NOTE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstEmoji(s) {
  const m = String(s || '').match(/\p{Extended_Pictographic}(️|‍\p{Extended_Pictographic})*/u);
  return m ? m[0] : null;
}

/** 按参数表校验一个值，返回 { ok, value, fix? } */
function checkValue(spec, raw, path, fixes, ctx) {
  if (raw === undefined || raw === null || raw === '') return { ok: false };
  switch (spec.type) {
    case 'text': {
      const v = String(raw).trim();
      if (!v) return { ok: false };
      if (spec.max && len(v) > spec.max) {
        fixes.push(`${path} 超过 ${spec.max} 字，已截断`);
        return { ok: true, value: cut(v, spec.max) };
      }
      return { ok: true, value: v };
    }
    case 'number': {
      const digits = String(raw).replace(/[^\d.-]/g, '');
      let v = typeof raw === 'number' ? raw : digits ? Number(digits) : NaN;
      if (!Number.isFinite(v)) return { ok: false };
      if (spec.min !== undefined && v < spec.min) { fixes.push(`${path} 小于 ${spec.min}，已修正`); v = spec.min; }
      if (spec.max !== undefined && v > spec.max) { fixes.push(`${path} 大于 ${spec.max}，已修正`); v = spec.max; }
      return { ok: true, value: v };
    }
    case 'emoji': {
      const e = firstEmoji(raw);
      if (!e) { fixes.push(`${path} 不是 emoji，已换成 ✨`); return { ok: true, value: '✨' }; }
      return { ok: true, value: e };
    }
    case 'image': {
      const id = String(raw).trim();
      return ctx.images.includes(id) ? { ok: true, value: id } : { ok: false };
    }
    case 'list': {
      if (!Array.isArray(raw)) return { ok: false };
      let arr = raw.map((x) => String(x ?? '').trim()).filter(Boolean);
      if (spec.max && arr.length > spec.max) { fixes.push(`${path} 超过 ${spec.max} 条，只保留前 ${spec.max} 条`); arr = arr.slice(0, spec.max); }
      if (spec.min && arr.length < spec.min) return { ok: false };
      if (spec.item) {
        arr = arr.map((x, i) => {
          if (len(x) > spec.item) { fixes.push(`${path}[${i}] 超过 ${spec.item} 字，已截断`); return cut(x, spec.item); }
          return x;
        });
      }
      return { ok: true, value: arr };
    }
    case 'items': {
      if (!Array.isArray(raw)) return { ok: false };
      let arr = [];
      for (const [i, item] of raw.entries()) {
        if (!item || typeof item !== 'object') continue;
        const obj = {};
        let good = true;
        for (const [k, fs] of Object.entries(spec.fields)) {
          const r = checkValue(fs, item[k], `${path}[${i}].${k}`, fixes, ctx);
          if (r.ok) obj[k] = r.value;
          else if (fs.required) good = false;
        }
        if (good) arr.push(obj);
        else fixes.push(`${path}[${i}] 缺少必填字段，已丢弃`);
      }
      if (spec.max && arr.length > spec.max) { fixes.push(`${path} 超过 ${spec.max} 条，只保留前 ${spec.max} 条`); arr = arr.slice(0, spec.max); }
      if (spec.min && arr.length < spec.min) return { ok: false };
      return { ok: true, value: arr };
    }
    default:
      return { ok: false };
  }
}

/** 校验一个镜头的参数；失败返回 null（调用方换兜底模板） */
export function checkParams(templateId, params, path, fixes, ctx) {
  const tpl = getTemplate(templateId);
  if (!tpl) return null;
  const out = {};
  for (const [k, spec] of Object.entries(tpl.params)) {
    const r = checkValue(spec, params?.[k], `${path}.${k}`, fixes, ctx);
    if (r.ok) out[k] = r.value;
    else if (spec.required) return null;
  }
  return out;
}

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS = { 十: 10, 百: 100, 千: 1000 };
const CN_IDIOM_RE = /一下|一起|一般|一定|一直|一样|一点|一切|唯一|统一|不一|万一|十分|千万别|千方百计/g;

/** 把中文数字串（如"三""十五""一百二十""三点五""二〇二六"）转成数字字符串；解析不出返回 null */
function parseCnNumber(token) {
  if (!token) return null;
  if (token.includes('点')) {
    const [intPart, fracPart] = token.split('点');
    const intVal = intPart ? parseCnNumber(intPart) : '0';
    if (intVal === null || !fracPart) return null;
    let frac = '';
    for (const ch of fracPart) {
      if (!(ch in CN_DIGITS)) return null;
      frac += String(CN_DIGITS[ch]);
    }
    return String(Number(`${intVal}.${frac}`));
  }
  // 不含十/百/千/万的连续纯数字（如"二〇二六""一二三"），按位拼接而不是覆盖
  if (!/[十百千万]/.test(token)) {
    let digits = '';
    for (const ch of token) {
      if (!(ch in CN_DIGITS)) return null;
      digits += String(CN_DIGITS[ch]);
    }
    return digits ? String(Number(digits)) : null;
  }
  let total = 0;
  let section = 0;
  let num = 0;
  let hasAny = false;
  for (const ch of token) {
    if (ch in CN_DIGITS) {
      num = CN_DIGITS[ch];
      hasAny = true;
    } else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch];
      section += (num || (unit === 10 && !hasAny ? 1 : 0)) * unit;
      num = 0;
      hasAny = true;
    } else if (ch === '万') {
      section = (section + num || 1) * 10000;
      total += section;
      section = 0;
      num = 0;
      hasAny = true;
    } else {
      return null;
    }
  }
  if (!hasAny) return null;
  return String(total + section + num);
}

/** 把文字里的数字都找出来（阿拉伯数字 + 常见中文数字，如"三步""百分之八十""一百二十"） */
export function numbersIn(text) {
  const s = String(text || '').replace(/(?<=\d),(?=\d{3}(?!\d))/g, ''); // 1,200 就是 1200
  const out = new Set((s.match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n))));
  const cleaned = s.replace(CN_IDIOM_RE, ' ');
  for (const m of cleaned.matchAll(/百分之([零〇一二两三四五六七八九十百千万点]+)/g)) {
    const v = parseCnNumber(m[1]);
    if (v !== null) out.add(v);
  }
  for (const m of cleaned.matchAll(/[零〇一二两三四五六七八九十百千万]+(?:点[零〇一二两三四五六七八九]+)?/g)) {
    const v = parseCnNumber(m[0]);
    if (v !== null) out.add(v);
  }
  return out;
}

/**
 * 防编造：画面上的数字、引用出处、账号名必须出现在用户需求里。
 * 数字对不上 → 整个镜头换成兜底模板；出处 / 账号对不上 → 只去掉这个字段。
 * 返回修正后的参数，或 null（需要换兜底模板）。
 */
export function guardFacts(template, params, sourceText, path, fixes) {
  if (!sourceText) return params;
  const known = numbersIn(sourceText);
  const unknown = (v) => [...numbersIn(v)].some((n) => !known.has(n));
  if (template === 'big_number' && unknown(params.value)) {
    fixes.push(`${path} 的数字「${params.value}」在需求里找不到，为避免编造已换掉这个画面`);
    return null;
  }
  if (template === 'ring' && unknown(String(params.percent))) {
    fixes.push(`${path} 的百分比「${params.percent}%」在需求里找不到，为避免编造已换掉这个画面`);
    return null;
  }
  if (template === 'bar_chart' && params.bars.some((b) => unknown(String(b.value)))) {
    fixes.push(`${path} 的柱状图数值在需求里找不到，为避免编造已换掉这个画面`);
    return null;
  }
  const out = { ...params };
  if (template === 'quote' && out.source && !String(sourceText).includes(out.source)) {
    fixes.push(`${path} 的引用出处「${out.source}」在需求里找不到，已去掉`);
    delete out.source;
  }
  if (template === 'ending' && out.handle && !String(sourceText).includes(out.handle.replace(/^@/, ''))) {
    fixes.push(`${path} 的账号「${out.handle}」用户没提供，已去掉`);
    delete out.handle;
  }
  return out;
}

/** 兜底：参数修不好的镜头改成"金句"，口播原话当画面文字，至少不会空屏 */
export function fallbackShot(narration, path, fixes) {
  fixes.push(`${path} 参数不完整，已改用「金句」模板展示口播原话`);
  return { template: 'quote', params: { quote: cut(narration, 36) } };
}

/**
 * 校验并修正模型输出的分镜。
 * 返回 { ok, storyboard, fixes, errors }；ok=false 表示结构性问题，应让模型重写。
 */
export function normalizeStoryboard(raw, { images = [], aspect = '9:16', brief = '' } = {}) {
  const fixes = [];
  const errors = [];
  const ctx = { images };
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.shots)) {
    return { ok: false, storyboard: null, fixes, errors: ['缺少 shots 数组'] };
  }
  let theme = raw.theme;
  if (!THEMES[theme]) {
    if (theme) fixes.push(`未知主题「${theme}」，已改用 paper`);
    theme = 'paper';
  }
  let shotsRaw = raw.shots.filter((s) => s && typeof s === 'object');
  if (shotsRaw.length > MAX_SHOTS) {
    const last = shotsRaw[shotsRaw.length - 1];
    const keepEnding = last?.template === 'ending';
    fixes.push(`镜头超过 ${MAX_SHOTS} 个，已保留前 ${keepEnding ? `${MAX_SHOTS - 1} 个并保留结尾镜头` : `${MAX_SHOTS} 个`}`);
    shotsRaw = keepEnding ? [...shotsRaw.slice(0, MAX_SHOTS - 1), last] : shotsRaw.slice(0, MAX_SHOTS);
  }
  const shots = [];
  shotsRaw.forEach((s, i) => {
    const path = `镜头${i + 1}`;
    const narration = cleanNarration(s.narration);
    if (!narration) {
      fixes.push(`${path} 没有口播，已丢弃`);
      return;
    }
    if (len(narration) > NARRATION_MAX) fixes.push(`${path} 口播 ${len(narration)} 字，超过建议的 ${NARRATION_MAX} 字（不影响生成）`);
    let template = String(s.template || '').trim();
    if (!getTemplate(template)) {
      fixes.push(`${path} 未知模板「${template}」`);
      shots.push({ narration, ...fallbackShot(narration, path, fixes) });
      return;
    }
    let params = checkParams(template, s.params, path, fixes, ctx);
    if (params) params = guardFacts(template, params, brief, path, fixes);
    if (!params) {
      shots.push({ narration, ...fallbackShot(narration, path, fixes) });
      return;
    }
    shots.push({ narration, template, params });
  });
  if (shots.length < MIN_SHOTS) errors.push(`有效镜头只有 ${shots.length} 个，至少要 ${MIN_SHOTS} 个`);
  // 节奏建议：同一模板连续超过 2 次只记录，不改
  for (let i = 2; i < shots.length; i++) {
    if (shots[i].template === shots[i - 1].template && shots[i].template === shots[i - 2].template) {
      fixes.push(`镜头${i - 1}–${i + 1} 连续 3 次用「${shots[i].template}」，画面可能单调`);
    }
  }
  return {
    ok: errors.length === 0,
    storyboard: { title: String(raw.title || '').slice(0, 40), theme, aspect, shots },
    fixes,
    errors,
  };
}

/** 从模型回复里宽容地取出 JSON（允许 ```json 包裹、前后有说明文字） */
export function extractJson(text) {
  const s = String(text || '');
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : s;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

export { TEMPLATES };
