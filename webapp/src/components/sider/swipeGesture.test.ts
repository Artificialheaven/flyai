import { describe, expect, it } from 'vitest'
import { shouldOpenSider } from './swipeGesture.js'

describe('shouldOpenSider', () => {
  it('右滑达到阈值时展开', () => {
    expect(shouldOpenSider(0, 300)).toBe(true)
    expect(shouldOpenSider(-100, 300)).toBe(true)
    expect(shouldOpenSider(-195, 300)).toBe(true)
  })

  it('慢速滑动未达阈值时收回', () => {
    expect(shouldOpenSider(-196, 300)).toBe(false)
    expect(shouldOpenSider(-300, 300)).toBe(false)
  })

  it('快速右滑即使位移未到阈值也自动展开', () => {
    expect(shouldOpenSider(-250, 300, 0.5, false)).toBe(true)
    // 几乎没动过的微抖动不误触
    expect(shouldOpenSider(-290, 300, 0.6, false)).toBe(false)
  })

  it('从展开状态左滑超过阈值或快速左滑时收起', () => {
    expect(shouldOpenSider(-50, 300, 0, true)).toBe(true)
    expect(shouldOpenSider(-106, 300, 0, true)).toBe(false)
    expect(shouldOpenSider(-40, 300, -0.5, true)).toBe(false)
  })

  it('越界位移先夹到范围内，宽度非法时保持关闭', () => {
    expect(shouldOpenSider(80, 300)).toBe(true)
    expect(shouldOpenSider(-500, 300)).toBe(false)
    expect(shouldOpenSider(0, 0)).toBe(false)
  })
})
