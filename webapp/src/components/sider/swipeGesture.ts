/** 左滑打开侧边栏：横向位移至少这么多像素才响应 */
export const OPEN_SIDER_DISTANCE = 56

/** 按下到判定之间超过这个时长（长按选字）就不再当作滑动 */
export const OPEN_SIDER_MAX_MS = 500

/** 横向位移要明显大于纵向（偏离水平方向不超过约 34°） */
const HORIZONTAL_RATIO = 1.5

/**
 * 是否是「主界面左滑」手势。
 *
 * dx 为手指相对按下点的水平位移（向左为负），要求在限定时间内向左滑够距离，
 * 且不是斜着上下滚动的动作。
 */
export const isOpenSiderSwipe = (
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  durationMs: number
) => {
  const dx = endX - startX
  const dy = endY - startY
  if (durationMs > OPEN_SIDER_MAX_MS || -dx < OPEN_SIDER_DISTANCE) {
    return false
  }
  return Math.abs(dx) > Math.abs(dy) * HORIZONTAL_RATIO
}
