import { describe, expect, it } from 'vitest'
import { shouldOpenSider } from './swipeGesture.js'

describe('shouldOpenSider', () => {
  it('右滑过半时展开', () => {
    expect(shouldOpenSider(0, 300)).toBe(true)
    expect(shouldOpenSider(-100, 300)).toBe(true)
    expect(shouldOpenSider(-149, 300)).toBe(true)
  })

  it('不到一半时收回', () => {
    expect(shouldOpenSider(-151, 300)).toBe(false)
    expect(shouldOpenSider(-300, 300)).toBe(false)
  })

  it('越界位移先夹到范围内，宽度非法时保持关闭', () => {
    expect(shouldOpenSider(80, 300)).toBe(true)
    expect(shouldOpenSider(-500, 300)).toBe(false)
    expect(shouldOpenSider(0, 0)).toBe(false)
  })
})
