import { describe, expect, it } from 'vitest'
import type { AssistantMessage, ReplyBlock } from './types.js'
import { buildReplyView } from './view.js'

const reply = (blocks: ReplyBlock[]): AssistantMessage => ({
  id: 'reply-1',
  role: 'assistant',
  createdAt: 0,
  model: null,
  prefix: true,
  status: 'done',
  blocks,
})

const tool = (id: string): ReplyBlock => ({
  type: 'tool',
  id,
  name: 'some_tool',
  status: 'done',
  preview: 'ok',
})

describe('buildReplyView', () => {
  it('工具调用前后的正文都进入 answer，并用空行分段', () => {
    const view = buildReplyView(
      reply([
        { type: 'text', text: '我先查一下。' },
        tool('call-1'),
        { type: 'text', text: '查到了，答案是 42。' },
      ]),
      false
    )
    expect(view.answer?.text).toBe('我先查一下。\n\n查到了，答案是 42。')
    expect(view.answer?.markdown).toBe('我先查一下。\n\n查到了，答案是 42。')
    // 工具仍在步骤区，过程性文字不再被抽成 text step。
    expect(view.steps.some((step) => step.type === 'tool')).toBe(true)
    expect(view.steps.some((step) => step.type === 'text')).toBe(false)
  })

  it('被思考隔开的正文同样保留在 answer', () => {
    const view = buildReplyView(
      reply([
        { type: 'text', text: '第一段' },
        { type: 'thinking', thinking: '想一想' },
        { type: 'text', text: '第二段' },
      ]),
      false
    )
    expect(view.answer?.text).toBe('第一段\n\n第二段')
    expect(view.steps.some((step) => step.type === 'thinking')).toBe(true)
  })

  it('相邻正文块直接拼接，不额外插空行', () => {
    const view = buildReplyView(
      reply([
        { type: 'text', text: '前半句，' },
        { type: 'text', text: '后半句。' },
      ]),
      false
    )
    expect(view.answer?.text).toBe('前半句，后半句。')
  })

  it('模板提示不混入正文', () => {
    const view = buildReplyView(
      reply([
        { type: 'text', text: '模板', isTemplate: true },
        tool('call-1'),
        { type: 'text', text: '正文' },
      ]),
      false
    )
    expect(view.answer?.text).toBe('正文')
  })
})
