// 相邻两个词之间要不要空格。字幕、给 AI 的文字稿和「文字稿」页共用这一份，三处显示才一致。
// prev 是前一个词，t 是这个词，before 是已经拼好的文字（不传就只看前一个词）
export function gapBetween(prev, t, before = prev) {
  if (!before || !/^[\x00-\x7f]/.test(t)) return '';
  // 标点、百分号紧跟前文；"3 . 5 %" 这种被拆开的小数要拼回 3.5%（"in 2019. 2020 was…" 是两句，不拼）
  if (/^[.,!?;:%'’]/.test(t) || (/(^|\D)\d{1,3}\.$/.test(before) && /^\d/.test(t))) return '';
  // 识别结果常把 10 拆成 1、0：挨着的单个数字要拼回去；2019 2020、iPhone 15 3倍 这种是两个数，不拼
  if (/^\d$/.test(prev) && /^\d(?!\d)/.test(t)) return '';
  // 自带句末标点的英文词（"2019.""well,"）后面也要空格；单独成词的点可能是网址、版本号，不加
  return /[A-Za-z0-9%]$/.test(before) || /[A-Za-z0-9][.,!?;:]$/.test(prev) ? ' ' : '';
}
