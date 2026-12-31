import type { AssistantMessage, Session } from '../chat/types.js'
import { runTemplateCells, type TemplateOp, type TemplateRunResult } from './templateRunner.js'

/** 输出侧模板：给一条 pending 助手消息准备上下文并执行。 */

const encoder = new TextEncoder()

export const sha256Hex = async (text: string): Promise<string> => {
  const subtle = typeof crypto !== 'undefined' ? crypto.subtle : undefined
  if (!subtle) {
    throw new Error('当前环境不支持 SHA-256，无法提交模板结果')
  }
  const digest = await subtle.digest('SHA-256', encoder.encode(text))
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

const messageText = (message: Session['messages'][number]): string => {
  if (message.role === 'user') {
    return message.content
  }
  if (message.role === 'assistant') {
    return message.blocks
      .filter((block) => block.type === 'text')
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('')
  }
  return ''
}

export const pendingAssistantMessages = (session: Session): AssistantMessage[] => {
  if (!session.st?.template?.output_enabled) {
    return []
  }
  return session.messages.filter(
    (message): message is AssistantMessage =>
      message.role === 'assistant' &&
      message.templateRendered === false &&
      typeof message.rawContent === 'string'
  )
}

export type PendingRender = {
  messageId: string
  content: string
  ops: TemplateOp[]
  errors: TemplateRunResult['errors']
  rawHash: string
}

/** 按 ``` / ~~~ 代码围栏切分：围栏内不执行 EJS，原样保留。 */
export const splitFencedSegments = (text: string): Array<{ text: string; literal: boolean }> => {
  const segments: Array<{ text: string; literal: boolean }> = []
  let buffer: string[] = []
  let literal = false
  let fence = ''
  const flush = () => {
    if (!buffer.length) {return}
    segments.push({ text: buffer.join('\n'), literal })
    buffer = []
  }
  for (const line of text.split('\n')) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      buffer.push(line)
      if (match && line.trim().startsWith(fence)) {
        flush()
        fence = ''
        literal = false
      }
      continue
    }
    if (match) {
      flush()
      literal = true
      fence = match[1]
      buffer.push(line)
      continue
    }
    buffer.push(line)
  }
  flush()
  return segments.length ? segments : [{ text, literal: false }]
}

export const renderPendingMessage = async (
  session: Session,
  message: AssistantMessage,
  globalVars: Record<string, unknown>
): Promise<PendingRender> => {
  const raw = message.rawContent || ''
  // 后端新增的字段（如 [InitialVariables] 的 initial / vars.initial）按可选透传；
  // chat/types 里的旧类型尚未声明时用结构化类型读取，避免阻塞并行后端改造。
  const template = session.st?.template as
    | {
        output_enabled?: boolean
        initial?: Record<string, unknown>
        vars?: {
          local?: Record<string, unknown>
          message?: Record<string, Record<string, unknown>>
          initial?: Record<string, unknown>
        }
      }
    | undefined
  const scopes = {
    message: {
      ...(template?.vars?.message?.[message.id] || {}),
      ...(message.templateVars || {}),
    },
    local: template?.vars?.local || {},
    global: globalVars,
    initial: template?.initial || template?.vars?.initial || {},
  }
  const chat = session.messages.map((item, index) => ({
    index,
    role: item.role,
    name:
      item.role === 'assistant'
        ? item.speakerName || session.characterName || ''
        : session.userName || '',
    content: messageText(item),
  }))
  const segments = splitFencedSegments(raw)
  type RenderEntry = {
    mode?: string
    position?: string
    index?: number
    order?: number
    content?: string
    template?: string
    condition?: string
    valid?: boolean
    render?: { mode?: string; position?: string; index?: number }
  }
  const templateWithRender = template as unknown as
    | { render?: { entries?: RenderEntry[] } }
    | undefined
  const entries = (
    Array.isArray(templateWithRender?.render?.entries)
      ? templateWithRender?.render?.entries || []
      : []
  ).filter((entry) => entry && entry.valid !== false)
  const messageIndex = session.messages.findIndex((item) => item.id === message.id)
  const messageCellIds = new Set<string>()
  const cells: Array<{ id: string; text: string }> = []
  segments.forEach((segment, index) => {
    if (segment.literal) {return}
    const id = `${message.id}#${index}`
    messageCellIds.add(id)
    cells.push({ id, text: segment.text })
  })
  const entryMeta = entries.map((entry, index) => {
    const contentId = `fx-render-${index}`
    const conditionId = `fx-render-cond-${index}`
    const text = String(entry.template ?? entry.content ?? '')
    cells.push({ id: contentId, text })
    if (entry.condition) {
      cells.push({
        id: conditionId,
        text: `<% if (${entry.condition}) { %>1<% } else { %>0<% } %>`,
      })
    }
    return { entry, contentId, conditionId: entry.condition ? conditionId : '' }
  })
  if (!cells.length) {cells.push({ id: message.id, text: '' })}
  const initial = template?.initial || template?.vars?.initial || {}
  const result = await runTemplateCells(cells, {
    messageId: message.id,
    scopes,
    initial,
    readonly: {
      stat_data: message.statData || session.st?.mvu?.stat_data || {},
    },
    defaultScope: 'message',
    escapeOutput: true,
    char: { name: session.characterName || '' },
    user: { name: session.userName || '' },
    group: (session.members || [])
      .filter((member) => !member.is_user)
      .map((member) => ({ name: member.name })),
    chat,
    worldbook: session.st?.write_context?.worldbook ?? undefined,
  })
  const messageErrors = result.errors.filter((item) =>
    messageCellIds.has(String(item.cellId || ''))
  )
  if (messageErrors.length > 0) {
    // 渲染失败不提交：保留原文（含模板代码），下次刷新会重试；
    // 绝不能把空结果写进消息，否则回复会被“清空”。
    throw new Error(messageErrors[0].message || '模板渲染失败')
  }
  const errorIds = new Set(result.errors.map((item) => item.cellId))
  const messageContent = segments
    .map((segment, index) =>
      segment.literal ? segment.text : (result.cells[`${message.id}#${index}`] ?? '')
    )
    .join('\n')
  const before: string[] = []
  const after: string[] = []
  for (const meta of entryMeta) {
    const { entry } = meta
    if (errorIds.has(meta.contentId)) {continue}
    if (meta.conditionId) {
      if (errorIds.has(meta.conditionId)) {continue}
      if ((result.cells[meta.conditionId] ?? '').trim() !== '1') {continue}
    }
    const content = result.cells[meta.contentId] ?? ''
    if (!content) {continue}
    const render = entry.render || {}
    const mode = String(render.mode || entry.mode || 'after')
    const position = String(render.position || entry.position || 'after')
    const index = render.index ?? entry.index
    let applies = true
    if (mode === 'index') {
      applies = typeof index === 'number' && index === messageIndex
    } else if (mode === 'before' || mode === 'after') {
      applies = true
    } else if (mode === 'unknown' || mode === '') {
      applies = position === 'before' || position === 'after'
    } else {
      applies = false
    }
    if (!applies) {continue}
    if (position === 'before') {before.push(content)}
    else {after.push(content)}
  }
  const content = [...before, messageContent, ...after]
    .filter((part) => part !== '')
    .join('\n')
  return {
    messageId: message.id,
    content,
    ops: result.ops,
    errors: result.errors,
    rawHash: await sha256Hex(raw),
  }
}
