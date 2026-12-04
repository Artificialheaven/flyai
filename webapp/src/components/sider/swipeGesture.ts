/** 快速甩动的速度阈值（px/ms） */
export const SWIPE_VELOCITY_THRESHOLD = 0.35

/** 慢速拖动吸附阈值：不超过抽屉宽度的 35% 且至多 108px */
export const OPEN_DRAG_RATIO = 0.35
export const OPEN_DRAG_MAX_PX = 108

export const openDragThreshold = (width: number): number =>
  Math.min(width * OPEN_DRAG_RATIO, OPEN_DRAG_MAX_PX)

/**
 * 拖动松手判定：快速甩动或位移达到阈值即吸附展开/收起。
 * offset 为相对展开位置的位移（0=展开，-width=收起）。
 */
export const shouldOpenSider = (
  offset: number,
  width: number,
  velocityX = 0,
  fromOpen = false
): boolean => {
  if (width <= 0) {
    return false
  }
  const clamped = Math.max(-width, Math.min(0, offset))
  if (velocityX >= SWIPE_VELOCITY_THRESHOLD && clamped > -width + 20) {
    return true
  }
  if (velocityX <= -SWIPE_VELOCITY_THRESHOLD && clamped < -20) {
    return false
  }
  const threshold = openDragThreshold(width)
  return fromOpen ? clamped > -threshold : clamped >= -width + threshold
}
