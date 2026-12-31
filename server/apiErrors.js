// 把模型服务的报错翻译成用户看得懂、知道该怎么办的话。
// 实测：百炼免费额度用完且开着"仅使用免费额度"时返回 403 + AllocationQuota.FreeTierOnly，
// 之前一律报"Key 无效"，误导用户去换 Key。
// 账号欠费是另一回事（400 + Arrearage），关开关没用，只能充值，要分开说。

export const QUOTA_MSG = '阿里百炼的免费额度用完了：到百炼控制台关掉「仅使用免费额度」或充值后再试（这是付费操作，按用量计费）';
export const ARREARS_MSG = '阿里百炼账号欠费了，到百炼控制台充值后再试';
/** 演示链接的访客管不了 Key、额度和充值，一律只看到这句 */
export const GUEST_MSG = '暂时用不了，请联系发链接给你的人';
export const BAD_KEY_MSG = '阿里百炼 API Key 无效，请在「设置」里检查';

function quotaMsgFor(provider, arrears) {
  if (!provider || provider === '阿里百炼') return arrears ? ARREARS_MSG : QUOTA_MSG;
  return `${provider}额度不足或账户欠费，请到对应控制台检查余额后再试`;
}

function badKeyMsgFor(provider) {
  if (!provider || provider === '阿里百炼') return BAD_KEY_MSG;
  return `${provider} API Key 无效，请在「设置」里检查`;
}

/** 藏起 Key：服务商的报错原文里可能带着它。填过的 Key 按原值找，别的按样子认（sk- 开头、Bearer 后面、火山方舟那种编号） */
export function hideKeys(text) {
  let s = String(text ?? '');
  for (const name of ['DASHSCOPE_API_KEY', 'ARK_API_KEY', 'SILICONFLOW_API_KEY']) if (process.env[name]?.length >= 8) s = s.replaceAll(process.env[name], '（已隐藏）');
  return s.replace(/\b(?:sk-|Bearer\s+)[\w.-]{6,}|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, '（已隐藏）');
}

/** status: HTTP 状态码；code / message: 服务返回的错误码和说明；provider: 供应商显示名（默认阿里百炼） */
export function explainApiError(status, rawCode = '', rawMessage = '', provider = '阿里百炼') {
  const code = hideKeys(rawCode);
  const message = hideKeys(rawMessage);
  const text = `${code} ${message}`;
  // 百炼每分钟用量超限也带 quota 字样（Throttling.AllocationQuota、insufficient_quota，状态码 429），等一会儿就好，不是欠费
  const free = /FreeTierOnly|free.{0,20}(?:quota|tier)/i.test(text);
  const arrears = /Arrearage|Overdue|insufficient.{0,20}balance/i.test(code) || (!free && /Arrearage|Overdue|insufficient.{0,20}balance|account is in good standing/i.test(text));
  const broke = free || arrears || /\bQuotaExceeded\b/i.test(text);
  const throttled = status === 429 || /Throttling|RateLimit/i.test(text);
  if (broke || (!throttled && /quota|insufficient/i.test(text))) return { message: quotaMsgFor(provider, arrears), fatal: true };
  if (status === 401 || /InvalidApiKey|Unauthorized|invalid.*api.?key/i.test(text)) return { message: badKeyMsgFor(provider), fatal: true };
  // needsModel：调用方可以把模型名补在后面，用户才知道去开通哪一个
  const where = provider === '阿里百炼' ? '到百炼控制台的「模型广场」' : `到${provider}控制台`;
  if (/not activated|Unpurchased|ModelNotFound|Model not exist|model.{0,80}does not exist/i.test(text)) return { message: `${provider}还没开通要用的模型：${where}开通后再试`, fatal: true, needsModel: true };
  if (status === 403 || /AccessDenied/i.test(text)) return { message: `${provider}拒绝了请求（${code || status}）：这个 Key 可能没开通该模型，${where}开通后再试`, fatal: true, needsModel: true };
  if (throttled) return { message: '模型服务太忙（限流），稍后再试', fatal: false };
  return { message: `模型服务返回错误（${code || status}）${message ? `：${message.slice(0, 120)}` : ''}`, fatal: false };
}

/** 从 OpenAI 兼容接口 / 百炼原生接口的错误体里取 code 和 message */
export function errorFields(data) {
  if (!data || typeof data !== 'object') return { code: '', message: '' };
  if (data.error && typeof data.error === 'object') return { code: data.error.code || data.error.type || '', message: data.error.message || '' };
  return { code: data.code || '', message: data.message || '' };
}

/** 任何报错 → 能直接给用户看的话：隐去 Key，英文报错、命令行输出这类原文换成大白话 */
export function plainError(message) {
  const s = hideKeys(message).trim();
  if (/ENOSPC|no space left/i.test(s)) return '磁盘空间不够了，腾出空间再试';
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|socket hang up/i.test(s)) return '连不上网络服务，请检查网络';
  if (/ENOENT|No such file/i.test(s)) return '有文件找不到了，请确认素材还在原来的位置';
  if (/退出码 |抽取音频失败|\bE[A-Z]{3,}: /.test(s) || !/[一-鿿]/.test(s)) return '处理时出错了，这一步没有做完';
  return s.replace(/模型服务返回错误（([^）]{0,40})[^）]*）[\s\S]*/, '模型服务出错了（$1），请稍后再试').slice(0, 300);
}

/**
 * 留在对话里的失败说明：{ text, settings }。settings 为 true 时界面给出「去设置」。
 * guest：演示链接的访客，管不了 Key 和额度；canSet：有没有设置页（网页版没有，Key 写在 .env 里）
 */
export function explainFailure(message, { guest = false, canSet = true } = {}) {
  const text = plainError(message);
  const badKey = /API Key|「设置」/.test(text);
  if (guest && (badKey || /额度|欠费|拒绝了请求|没开通/.test(text))) return { text: GUEST_MSG, settings: false };
  if (badKey && !canSet) return { text: text.replace(/请在「设置」里.*$/, '请在 .env 文件里填好正确的 Key，再重新启动小剪'), settings: false };
  return { text, settings: badKey };
}
