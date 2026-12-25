// 字幕样式：界面选择、工具参数和画字幕共用这一份。
// size 是画面短边 / 高度的比例系数；box 是文字底框；big 是重点词放大倍数
export const SUBTITLE_STYLES = {
  classic: { name: '经典白字', desc: '白字黑边，百搭', color: '#FFFFFF', highlight: '#FFD84D', size: 0.055, stroke: 1 / 12, max_chars: 10 },
  bold: { name: '醒目大字', desc: '更大更粗，一次几个字，适合竖屏口播', color: '#FFFFFF', highlight: '#FFE14D', size: 0.068, stroke: 1 / 8, max_chars: 7, weight: 1, y_ratio: 0.8 },
  box: { name: '黑底白字', desc: '半透明底框，画面杂也看得清', color: '#FFFFFF', highlight: '#FFD84D', size: 0.047, stroke: 0, max_chars: 13, weight: 1, box: 'rgba(12,13,17,0.78)' },
  pop: { name: '重点词变色', desc: '关键词黄色放大，其余白字', color: '#FFFFFF', highlight: '#FFE14D', size: 0.06, stroke: 1 / 9, max_chars: 9, weight: 1, big: 1.18, auto: true },
};
