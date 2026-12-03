import { describe, expect, it } from 'vitest'
import { isOpenSiderSwipe } from './swipeGesture.js'

describe('isOpenSiderSwipe', () => {
  it('向左滑够距离且接近水平时打开侧边栏', () => {
    expect(isOpenSiderSwipe(200, 300, 100, 304, 200)).toBe(true)
    expect(isOpenSiderSwipe(200, 300, 100, 340, 200)).toBe(true)
  })

  it('距离不够、方向相反或斜向滚动时忽略', () => {
    expect(isOpenSiderSwipe(200, 300, 160, 300, 200)).toBe(false)
    expect(isOpenSiderSwipe(200, 300, 320, 300, 200)).toBe(false)
    expect(isOpenSiderSwipe(200, 300, 120, 380, 200)).toBe(false)
  })

  it('长按后再拖动（选字）不触发', () => {
    expect(isOpenSiderSwipe(200, 300, 100, 300, 700)).toBe(false)
  })
})
