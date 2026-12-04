import { describe, expect, it } from 'vitest'
import { isOpenSiderSwipe } from './swipeGesture.js'

describe('isOpenSiderSwipe', () => {
  it('向右滑够距离且接近水平时打开侧边栏', () => {
    expect(isOpenSiderSwipe(100, 300, 200, 304, 200)).toBe(true)
    expect(isOpenSiderSwipe(100, 300, 200, 340, 200)).toBe(true)
  })

  it('距离不够、方向相反或斜向滚动时忽略', () => {
    expect(isOpenSiderSwipe(100, 300, 140, 300, 200)).toBe(false)
    expect(isOpenSiderSwipe(100, 300, 0, 300, 200)).toBe(false)
    expect(isOpenSiderSwipe(120, 300, 200, 380, 200)).toBe(false)
  })

  it('长按后再拖动（选字）不触发', () => {
    expect(isOpenSiderSwipe(100, 300, 200, 300, 700)).toBe(false)
  })
})
