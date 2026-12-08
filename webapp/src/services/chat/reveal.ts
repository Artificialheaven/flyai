/**
 * 流式文字的平滑显示节流器。
 *
 * 上游一次可能吐出几十个 token，直接渲染会有明显的“整块跳字”。这里把收到的
 * 文字按字素排队，用相邻 chunk 的到达间隔估计“下一个 chunk 何时到”，再按
 * 截止时间反推当前应显示的速度：既不会整块跳，也不会让显示越落越远。
 *
 * 只负责文字（正文/思考），结构事件由调用方保证顺序。
 */

export type RevealKind = 'text' | 'thinking'

export interface RevealPacerOptions {
  /** 每次释放一小段文字时回调，调用方负责写入消息与重绘 */
  onApply: (kind: RevealKind, text: string) => void
  /** 测试注入时钟，默认 Date.now */
  now?: () => number
  /** 最慢速度（字/秒），太小会让一个字也显示得很慢 */
  minRate?: number
  /** 正常追赶时的上限（字/秒），避免一帧跳太多 */
  maxRate?: number
  /** 收尾时的基础速度（字/秒） */
  drainRate?: number
  /** 期望在“下一个 chunk 到达”的多少比例内显示完当前积压 */
  horizon?: number
  /** 速率平滑的时间常数（秒），越大越稳但越迟钝 */
  smoothing?: number
  /** 首帧的到达间隔估计（毫秒） */
  initialInterval?: number
  /** 正常每帧最多释放的字素数 */
  maxPerFrame?: number
  /** 收尾时每帧最多释放的字素数 */
  maxDrainPerFrame?: number
}

type Segmenter = {
  segment: (input: string) => Iterable<{ segment: string }>
}

type SegmenterCtor = new (
  locale?: string,
  options?: { granularity: 'grapheme' }
) => Segmenter

const SegmenterClass = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter
const segmenter = SegmenterClass ? new SegmenterClass('zh', { granularity: 'grapheme' }) : null

/**
 * 按用户可见字符（字素）切分：emoji、组合音标、肤色修饰都不会被切成两半。
 * 没有 Intl.Segmenter 的环境退回按码点切分。
 */
export const splitGraphemes = (text: string): string[] => {
  if (!text) {
    return []
  }
  if (!segmenter) {
    return Array.from(text)
  }
  const out: string[] = []
  for (const part of segmenter.segment(text)) {
    out.push(part.segment)
  }
  return out
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

interface PendingChunk {
  kind: RevealKind
  segments: string[]
  pos: number
}

export class RevealPacer {
  private readonly onApply: (kind: RevealKind, text: string) => void
  private readonly now: () => number
  private readonly minRate: number
  private readonly maxRate: number
  private readonly drainRate: number
  private readonly horizon: number
  private readonly smoothing: number
  private readonly maxPerFrame: number
  private readonly maxDrainPerFrame: number

  private chunks: PendingChunk[] = []
  /** 尚未显示的字素数 */
  private backlog = 0
  /** 相邻 chunk 到达间隔的估计（毫秒） */
  private interval: number
  private lastArrival = -1
  /** 当前速度（字素/秒） */
  private rate = 0
  /** 上一帧剩下的不足一个字素的预算 */
  private carry = 0
  private draining = false

  constructor(options: RevealPacerOptions) {
    this.onApply = options.onApply
    this.now = options.now ?? Date.now
    this.minRate = options.minRate ?? 20
    this.maxRate = options.maxRate ?? 300
    this.drainRate = options.drainRate ?? 600
    this.horizon = options.horizon ?? 0.75
    this.smoothing = options.smoothing ?? 0.12
    this.maxPerFrame = options.maxPerFrame ?? 12
    this.maxDrainPerFrame = options.maxDrainPerFrame ?? 24
    this.interval = options.initialInterval ?? 120
  }

  get busy(): boolean {
    return this.backlog > 0
  }

  /** 供测试观察当前的到达间隔估计 */
  get estimatedInterval(): number {
    return this.interval
  }

  /** 当前速度（字素/秒） */
  get currentRate(): number {
    return this.rate
  }

  push(kind: RevealKind, text: string): void {
    if (!text) {
      return
    }
    const segments = splitGraphemes(text)
    if (segments.length === 0) {
      return
    }
    this.chunks.push({ kind, segments, pos: 0 })
    this.backlog += segments.length
    const now = this.now()
    if (this.lastArrival >= 0) {
      const gap = now - this.lastArrival
      // 同一网络包里的多条 delta 间隔接近 0，不能当成“上游节奏”
      if (gap >= 16 && gap <= 1500) {
        this.interval = clamp(this.interval * 0.7 + gap * 0.3, 60, 800)
      }
    }
    this.lastArrival = now
  }

  /** 进入收尾：不再等下一个 chunk，尽快把剩余文字放完 */
  startDrain(): void {
    this.draining = true
    // 收尾不重新爬坡：直接从收尾速度开始，把尾巴快速放完
    this.rate = Math.max(this.rate, this.drainRate)
    this.carry = Math.max(this.carry, 1)
  }

  /**
   * 推进一帧。dt 为距上一帧的秒数；返回是否释放了文字。
   */
  tick(dt: number): boolean {
    const delta = dt > 0 ? Math.min(dt, 0.1) : 1 / 60
    if (!this.busy) {
      this.rate = 0
      this.carry = 0
      return false
    }
    const target = this.draining
      ? Math.min(Math.max(this.backlog / 0.15, this.drainRate), 4000)
      : clamp(this.backlog / ((this.interval / 1000) * this.horizon), this.minRate, this.maxRate)
    // 一阶平滑：chunk 忽大忽小时速度不要跟着抖
    const blend = 1 - Math.exp(-delta / this.smoothing)
    this.rate += (target - this.rate) * blend
    if (!this.draining && this.rate < this.minRate) {
      this.rate = this.minRate
    }
    const budget = this.rate * delta + this.carry
    const limit = this.draining ? this.maxDrainPerFrame : this.maxPerFrame
    const count = Math.min(Math.floor(budget), limit, this.backlog)
    this.carry = Math.min(1, budget - count)
    if (count <= 0) {
      return false
    }
    return this.release(count)
  }

  /** 立即放完所有积压（隐藏页面、切换会话、终止时用） */
  flushAll(): void {
    if (!this.busy) {
      return
    }
    this.release(this.backlog)
    this.rate = 0
    this.carry = 0
  }

  private release(count: number): boolean {
    let remaining = count
    const out: Array<{ kind: RevealKind; text: string }> = []
    while (remaining > 0 && this.chunks.length > 0) {
      const chunk = this.chunks[0]
      const take = Math.min(remaining, chunk.segments.length - chunk.pos)
      if (take > 0) {
        const text = chunk.segments.slice(chunk.pos, chunk.pos + take).join('')
        chunk.pos += take
        remaining -= take
        this.backlog -= take
        const last = out[out.length - 1]
        if (last && last.kind === chunk.kind) {
          last.text += text
        } else {
          out.push({ kind: chunk.kind, text })
        }
      }
      if (chunk.pos >= chunk.segments.length) {
        this.chunks.shift()
      }
    }
    for (const part of out) {
      this.onApply(part.kind, part.text)
    }
    return out.length > 0
  }
}
