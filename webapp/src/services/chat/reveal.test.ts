import { describe, expect, it } from 'vitest'

import { RevealPacer, splitGraphemes } from './reveal.js'

describe('splitGraphemes', () => {
  it('keeps emoji and combining marks together', () => {
    expect(splitGraphemes('👨‍👩‍👧‍👦')).toEqual(['👨‍👩‍👧‍👦'])
    expect(splitGraphemes('e\u0301')).toEqual(['e\u0301'])
    expect(splitGraphemes('a👍🏽b')).toEqual(['a', '👍🏽', 'b'])
  })
})

const collect = () => {
  const applied: Array<{ kind: string; text: string }> = []
  const pacer = new RevealPacer({
    onApply: (kind, text) => applied.push({ kind, text }),
    now: () => 0,
  })
  return { applied, pacer }
}

describe('RevealPacer', () => {
  it('spreads one chunk over several frames instead of jumping', () => {
    const { applied, pacer } = collect()
    pacer.push('text', '一二三四五六七八九十甲乙')
    expect(pacer.busy).toBe(true)

    let frames = 0
    while (pacer.busy && frames < 600) {
      pacer.tick(1 / 60)
      frames += 1
    }

    expect(applied.map((part) => part.text).join('')).toBe('一二三四五六七八九十甲乙')
    expect(frames).toBeGreaterThan(3)
    // 每帧最多 4 个字，肉眼是连续增长而不是整块跳
    for (const part of applied) {
      expect(splitGraphemes(part.text).length).toBeLessThanOrEqual(4)
    }
  })

  it('adapts speed when a chunk arrives before the backlog is finished', () => {
    const { pacer } = collect()
    pacer.push('text', 'a'.repeat(30))
    pacer.tick(1 / 60)
    pacer.push('text', 'b'.repeat(30))
    expect(pacer.busy).toBe(true)

    let frames = 0
    while (pacer.busy && frames < 600) {
      pacer.tick(1 / 60)
      frames += 1
    }
    expect(frames).toBeLessThan(120)
  })

  it('drains fast after the stream ends', () => {
    const { applied, pacer } = collect()
    pacer.push('text', '结'.repeat(60))
    pacer.startDrain()

    let frames = 0
    while (pacer.busy && frames < 600) {
      pacer.tick(1 / 60)
      frames += 1
    }

    expect(frames).toBeLessThanOrEqual(10)
    expect(applied.map((part) => part.text).join('')).toBe('结'.repeat(60))
  })

  it('keeps text and thinking in arrival order', () => {
    const { applied, pacer } = collect()
    pacer.push('thinking', '想一')
    pacer.push('text', '回答')
    pacer.flushAll()

    expect(applied).toEqual([
      { kind: 'thinking', text: '想一' },
      { kind: 'text', text: '回答' },
    ])
    expect(pacer.busy).toBe(false)
  })

  it('keeps up with a realistic burst stream without big frame jumps', () => {
    const applied: string[] = []
    let now = 0
    const pacer = new RevealPacer({ onApply: (_kind, text) => applied.push(text), now: () => now })
    const chunk = '这是一段二十个字的流式内容用来测试节奏感'
    const perChunk = 20
    const interval = 120
    let pushed = 0
    const frameMs = 1000 / 60
    let maxPerFrame = 0
    for (let frame = 0; frame < 60 * 4; frame += 1) {
      // 每 120ms 上游到一块 20 字，共 12 块
      while (pushed < 12 && now >= pushed * interval) {
        pacer.push('text', chunk.slice(0, perChunk))
        pushed += 1
      }
      const before = applied.join('').length
      pacer.tick(frameMs / 1000)
      const added = applied.join('').length - before
      maxPerFrame = Math.max(maxPerFrame, added)
      now += frameMs
    }
    expect(maxPerFrame).toBeLessThanOrEqual(5)
    // 收尾时会在 100ms 左右把尾巴放完
    pacer.startDrain()
    for (let frame = 0; frame < 30 && pacer.busy; frame += 1) {
      pacer.tick(1 / 60)
    }
    expect(applied.join('').length).toBe(perChunk * 12)
  })

  it('estimates the arrival interval from gaps between chunks', () => {
    let now = 0
    const pacer = new RevealPacer({ onApply: () => {}, now: () => now })
    pacer.push('text', 'a')
    now = 40
    pacer.push('text', 'b')
    expect(pacer.estimatedInterval).toBeGreaterThan(60)
    expect(pacer.estimatedInterval).toBeLessThan(120)
  })
})
