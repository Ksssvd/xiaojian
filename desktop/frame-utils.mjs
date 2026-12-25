// 帧检查的纯函数（不依赖 Electron，方便单测）

/** 纯黑或全透明 = 没画出来（所有主题背景都不是纯黑，正常帧不会这样） */
export function looksBlank(bitmap) {
  const step = Math.max(4, Math.floor(bitmap.length / 4 / 400) * 4);
  for (let i = 0; i < bitmap.length; i += step) {
    if (bitmap[i] || bitmap[i + 1] || bitmap[i + 2]) return false;
  }
  return true;
}
