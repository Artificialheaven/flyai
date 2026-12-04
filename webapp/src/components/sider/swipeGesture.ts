/**
 * 拖动松手判定：抽屉位移过半（或超过固定阈值，取较小者）即吸附展开。
 * offset 为相对展开位置的位移（0=展开，-width=收起）。
 */
export const shouldOpenSider = (offset: number, width: number): boolean => {
  if (width <= 0) {
    return false
  }
  const clamped = Math.max(-width, Math.min(0, offset))
  return clamped > -width / 2
}
