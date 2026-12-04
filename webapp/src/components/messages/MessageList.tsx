import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import type { MarkdownRenderOptions } from '../markdown/SanitizedHtml.js'
import type { CardAppCapabilities, CardAppWriteContext } from '../../services/st/cardApp.js'
import { authorRuntimeMessages } from '../../services/st/authorRuntime.js'
import { mergeRegexScripts } from '../../services/st/regex.js'
import { CardAppCharacterContext, CardAppChatContext } from '../markdown/CardAppFrame.js'
import { MarkdownMacroNamesContext } from '../markdown/Markdown.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { TombstoneNotice } from './TombstoneNotice.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
/** 消息末尾互动卡片默认只挂载可视区域附近的 10 楼 */
const CARD_WINDOW = 10
/** 超过该消息数才启用整消息虚拟化，短会话保持完全挂载 */
const ROW_VIRTUAL_THRESHOLD = 60
/** 虚拟化时视口附近挂载的消息窗口 */
const ROW_WINDOW = 24
/** 还没测量过真实高度的消息使用的占位高度 */
const ROW_ESTIMATE_HEIGHT = 160
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({
  session,
  streaming,
  footer,
  onAtBottomChange,
  scrollToBottomRef,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
  /** 是否贴近底部变化（用于输入框上方的回到底部按钮） */
  onAtBottomChange?: (atBottom: boolean) => void
  /** 父组件可调用以强制回到底部 */
  scrollToBottomRef?: { current: (() => void) | null }
}) => {
  const isMobile = useIsMobile()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  /** 发送后把用户消息钉在视口顶部的锚点（内容索引）。 */
  const anchorRef = useRef<{ index: number } | null>(null)
  /** 用户主动滚动后，本轮生成不再自动滚动。 */
  const followLockedRef = useRef(false)
  const prevStreamingRef = useRef(streaming)
  const lastSessionIdRef = useRef(session.id)
  const atBottomRef = useRef(true)
  const cardRafRef = useRef(0)
  const layoutAnchorRef = useRef<{ index: number; top: number } | null>(null)
  const messages = getVisibleMessages(session)
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const [cardRange, setCardRange] = useState(() => ({
    start: Math.max(0, messages.length - CARD_WINDOW),
    end: messages.length,
  }))
  const cardRangeRef = useRef(cardRange)
  cardRangeRef.current = cardRange
  const virtualizeRows = messages.length > ROW_VIRTUAL_THRESHOLD
  const [rowRange, setRowRange] = useState(() => ({
    start: Math.max(0, messages.length - ROW_WINDOW),
    end: messages.length,
  }))
  const rowRangeRef = useRef(rowRange)
  rowRangeRef.current = rowRange
  const rowHeightsRef = useRef(new Map<string, number>())
  const messagesVersion = `${messages.length}:${messages[0]?.id ?? ''}:${messages.at(-1)?.id ?? ''}`
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  const pinAnchor = useCallback(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    const anchor = anchorRef.current
    if (!scroll || !content || !anchor) {
      return
    }
    const el = content.children[anchor.index] as HTMLElement | undefined
    if (!el) {
      return
    }
    const top =
      el.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
    scroll.scrollTop = Math.max(0, top)
    scrollTopRef.current = scroll.scrollTop
  }, [])
  /** 只挂载可视区域附近（最少 10 楼）的消息末尾卡片，避免长会话堆满 iframe。 */
  const updateCardWindow = useCallback(() => {
    const el = scrollRef.current
    const content = contentRef.current
    if (!el || !content) {
      return
    }
    const total = content.children.length
    if (total === 0) {
      return
    }
    let start = 0
    let end = total
    const nearBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
    if (nearBottom) {
      layoutAnchorRef.current = null
    }
    if (nearBottom) {
      start = Math.max(0, total - CARD_WINDOW)
    } else if (el.scrollTop < STICKY_THRESHOLD) {
      end = Math.min(total, CARD_WINDOW)
    } else {
      // 以视口中线所在的消息为中心取窗口，向上下滑动时窗口跟随移动
      const rect = el.getBoundingClientRect()
      const middle = rect.top + el.clientHeight / 2
      let lo = 0
      let hi = total - 1
      let center = total - 1
      while (lo <= hi) {
        const probe = (lo + hi) >> 1
        const box = (content.children[probe] as HTMLElement).getBoundingClientRect()
        if (box.bottom <= middle) {
          lo = probe + 1
        } else if (box.top >= middle) {
          hi = probe - 1
        } else {
          center = probe
          break
        }
      }
      if (lo > hi) {
        center = Math.min(total - 1, Math.max(0, lo))
      }
      start = Math.max(0, center - Math.floor(CARD_WINDOW / 2))
      end = Math.min(total, start + CARD_WINDOW)
      if (end - start < CARD_WINDOW) {
        start = Math.max(0, end - CARD_WINDOW)
      }
    }
    const current = cardRangeRef.current
    const desiredCenter = start + Math.floor((end - start) / 2)
    const currentCenter = current.start + Math.floor((current.end - current.start) / 2)
    // 窗口中心移动不足 3 楼时保持原窗口，避免滚动时每经过一条消息就重建 iframe。
    if (
      !nearBottom &&
      el.scrollTop >= STICKY_THRESHOLD &&
      current.end > current.start &&
      Math.abs(desiredCenter - currentCenter) < 3
    ) {
      return
    }
    if (current.start === start && current.end === end) {
      return
    }
    // 卡片挂载/卸载会改变消息高度；记录视口顶部附近的消息，布局后把滚动位置补偿回来。
    if (!nearBottom) {
      const scrollRect = el.getBoundingClientRect()
      let lo = 0
      let hi = total - 1
      let anchorIndex = total - 1
      while (lo <= hi) {
        const probe = (lo + hi) >> 1
        const box = (content.children[probe] as HTMLElement).getBoundingClientRect()
        if (box.bottom <= scrollRect.top) {
          lo = probe + 1
        } else {
          anchorIndex = probe
          hi = probe - 1
        }
      }
      const anchorEl = content.children[anchorIndex] as HTMLElement | undefined
      layoutAnchorRef.current = anchorEl
        ? { index: anchorIndex, top: anchorEl.getBoundingClientRect().top - scrollRect.top }
        : null
    } else {
      layoutAnchorRef.current = null
    }
    setCardRange((prev) =>
      prev.start === start && prev.end === end ? prev : { start, end }
    )
  }, [])

  /** 整消息虚拟化：只挂载视口附近的消息内容，其余保留已测量的占位高度。 */
  const updateRowWindow = useCallback(() => {
    if (!virtualizeRows) {
      return
    }
    const el = scrollRef.current
    const content = contentRef.current
    if (!el || !content) {
      return
    }
    const total = content.children.length
    if (total === 0) {
      return
    }
    let start = 0
    let end = total
    const nearBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
    if (nearBottom) {
      layoutAnchorRef.current = null
    }
    if (nearBottom) {
      start = Math.max(0, total - ROW_WINDOW)
    } else if (el.scrollTop < STICKY_THRESHOLD) {
      end = Math.min(total, ROW_WINDOW)
    } else {
      const rect = el.getBoundingClientRect()
      const middle = rect.top + el.clientHeight / 2
      let lo = 0
      let hi = total - 1
      let center = total - 1
      while (lo <= hi) {
        const probe = (lo + hi) >> 1
        const box = (content.children[probe] as HTMLElement).getBoundingClientRect()
        if (box.bottom <= middle) {
          lo = probe + 1
        } else if (box.top >= middle) {
          hi = probe - 1
        } else {
          center = probe
          break
        }
      }
      if (lo > hi) {
        center = Math.min(total - 1, Math.max(0, lo))
      }
      start = Math.max(0, center - Math.floor(ROW_WINDOW / 2))
      end = Math.min(total, start + ROW_WINDOW)
      if (end - start < ROW_WINDOW) {
        start = Math.max(0, end - ROW_WINDOW)
      }
    }
    const current = rowRangeRef.current
    const desiredCenter = start + Math.floor((end - start) / 2)
    const currentCenter = current.start + Math.floor((current.end - current.start) / 2)
    if (
      !nearBottom &&
      el.scrollTop >= STICKY_THRESHOLD &&
      current.end > current.start &&
      Math.abs(desiredCenter - currentCenter) < 3
    ) {
      return
    }
    if (current.start === start && current.end === end) {
      return
    }
    if (!nearBottom) {
      const scrollRect = el.getBoundingClientRect()
      let lo = 0
      let hi = total - 1
      let anchorIndex = total - 1
      while (lo <= hi) {
        const probe = (lo + hi) >> 1
        const box = (content.children[probe] as HTMLElement).getBoundingClientRect()
        if (box.bottom <= scrollRect.top) {
          lo = probe + 1
        } else {
          anchorIndex = probe
          hi = probe - 1
        }
      }
      const anchorEl = content.children[anchorIndex] as HTMLElement | undefined
      layoutAnchorRef.current = anchorEl
        ? { index: anchorIndex, top: anchorEl.getBoundingClientRect().top - scrollRect.top }
        : null
    }
    setRowRange({ start, end })
  }, [virtualizeRows])

  const scheduleCardWindow = useCallback(() => {
    if (typeof window === 'undefined' || cardRafRef.current) {
      return
    }
    cardRafRef.current = window.requestAnimationFrame(() => {
      cardRafRef.current = 0
      updateCardWindow()
      updateRowWindow()
    })
  }, [updateCardWindow, updateRowWindow])

  useEffect(() => {
    return () => {
      if (cardRafRef.current && typeof window !== 'undefined') {
        window.cancelAnimationFrame(cardRafRef.current)
      }
    }
  }, [])

  const reportAtBottom = useCallback(
    (value: boolean) => {
      if (atBottomRef.current === value) {
        return
      }
      atBottomRef.current = value
      onAtBottomChange?.(value)
    },
    [onAtBottomChange]
  )

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current && !followLockedRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
      reportAtBottom(true)
    }
  }, [reportAtBottom])

  /** 用户点「回到底部」：无视当前跟随锁定，直接跳到最后并恢复跟随。 */
  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    anchorRef.current = null
    followLockedRef.current = false
    stickyRef.current = true
    el.scrollTop = el.scrollHeight
    scrollTopRef.current = el.scrollTop
    reportAtBottom(true)
    updateCardWindow()
    updateRowWindow()
  }, [reportAtBottom, updateCardWindow, updateRowWindow])

  useEffect(() => {
    if (scrollToBottomRef) {
      scrollToBottomRef.current = jumpToBottom
    }
    return () => {
      if (scrollToBottomRef && scrollToBottomRef.current === jumpToBottom) {
        scrollToBottomRef.current = null
      }
    }
  }, [jumpToBottom, scrollToBottomRef])

  // 消息集合变化后按当前滚动位置重新计算卡片/消息窗口。
  useLayoutEffect(() => {
    updateCardWindow()
    updateRowWindow()
  }, [messagesVersion, versions, isMobile, updateCardWindow, updateRowWindow])

  // 记录已挂载消息的真实高度，卸载后用它撑住占位空间。
  useLayoutEffect(() => {
    if (!virtualizeRows) {
      return
    }
    const measure = (element: HTMLElement, index: number) => {
      const message = messagesRef.current[index]
      if (!message) {
        return
      }
      const height = element.getBoundingClientRect().height
      if (height > 0) {
        rowHeightsRef.current.set(message.id, height)
      }
    }
    const content = contentRef.current
    if (!content) {
      return
    }
    if (typeof ResizeObserver === 'undefined') {
      for (let index = rowRange.start; index < rowRange.end; index += 1) {
        const element = content.children[index] as HTMLElement | undefined
        if (element) {
          measure(element, index)
        }
      }
      return
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const element = entry.target as HTMLElement
        const index = Number(element.dataset.messageIndex)
        if (Number.isFinite(index)) {
          measure(element, index)
        }
      }
    })
    for (let index = rowRange.start; index < rowRange.end; index += 1) {
      const element = content.children[index] as HTMLElement | undefined
      if (element) {
        measure(element, index)
        observer.observe(element)
      }
    }
    return () => observer.disconnect()
  }, [virtualizeRows, rowRange.start, rowRange.end, messagesVersion, versions])

  // 消息/卡片窗口变化导致高度变化时，保持视口顶部锚定的消息不动。
  useLayoutEffect(() => {
    const anchor = layoutAnchorRef.current
    if (!anchor) {
      return
    }
    layoutAnchorRef.current = null
    const el = scrollRef.current
    const content = contentRef.current
    const child = content?.children[anchor.index] as HTMLElement | undefined
    if (!el || !child) {
      return
    }
    const top = child.getBoundingClientRect().top - el.getBoundingClientRect().top
    const delta = top - anchor.top
    if (Math.abs(delta) > 0.5) {
      el.scrollTop += delta
      scrollTopRef.current = el.scrollTop
    }
  }, [cardRange, rowRange])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(() => {
      if (anchorRef.current && !followLockedRef.current) {
        pinAnchor()
      } else {
        scrollToBottom()
      }
    })
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, pinAnchor, scrollToBottom])

  // 发送后把用户消息钉在视口顶部；用户主动滚动则交还控制权。
  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) {
      return
    }
    const restore = restoreScrollRef.current
    if (restore) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(restore.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - restore.top
      }
      restoreScrollRef.current = null
      return
    }
    const sessionChanged = lastSessionIdRef.current !== session.id
    lastSessionIdRef.current = session.id
    const wasStreaming = prevStreamingRef.current
    prevStreamingRef.current = streaming
    if (sessionChanged) {
      anchorRef.current = null
      followLockedRef.current = false
      stickyRef.current = true
      setCardRange({
        start: Math.max(0, messages.length - CARD_WINDOW),
        end: messages.length,
      })
      setRowRange({
        start: Math.max(0, messages.length - ROW_WINDOW),
        end: messages.length,
      })
      scrollToBottom()
      updateCardWindow()
      updateRowWindow()
      return
    }
    if (!streaming) {
      anchorRef.current = null
      followLockedRef.current = false
      if (stickyRef.current) {
        scrollToBottom()
      }
      return
    }
    if (followLockedRef.current) {
      return
    }
    const last = messages.at(-1)
    const prev = messages.at(-2)
    const userIndex =
      last?.role === 'user'
        ? messages.length - 1
        : last?.role === 'assistant' && prev?.role === 'user'
          ? messages.length - 2
          : -1
    if (userIndex >= 0 && (userIndex !== anchorRef.current?.index || !wasStreaming)) {
      anchorRef.current = { index: userIndex }
      stickyRef.current = false
      if (virtualizeRows) {
        setRowRange((previous) => {
          if (userIndex >= previous.start && userIndex < previous.end) {
            return previous
          }
          const start = Math.max(
            0,
            Math.min(userIndex - 2, messages.length - ROW_WINDOW)
          )
          return { start, end: Math.min(messages.length, start + ROW_WINDOW) }
        })
      }
      pinAnchor()
      return
    }
    if (!anchorRef.current) {
      stickyRef.current = true
      scrollToBottom()
    }
  }, [session.id, lastMessageId, streaming, messages, pinAnchor, scrollToBottom, updateCardWindow, updateRowWindow, virtualizeRows])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (anchorRef.current) {
      pinAnchor()
    } else if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      reportAtBottom(nearBottom)
      scheduleCardWindow()
      if (anchorRef.current || followLockedRef.current) {
        scrollTopRef.current = el.scrollTop
        return
      }
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (nearBottom) {
        stickyRef.current = true
      } else if (el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
    }
    // 只有用户自己的滚动才打断锚定；程序滚动不会触发这些事件。
    const interrupt = () => {
      if (!anchorRef.current) {
        return
      }
      anchorRef.current = null
      followLockedRef.current = true
      stickyRef.current = false
    }
    const onWheel = () => interrupt()
    const onTouchMove = () => interrupt()
    const onPointerDown = (event: PointerEvent) => {
      if (event.target === el) {
        interrupt()
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)
      ) {
        interrupt()
      }
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('touchmove', onTouchMove, { passive: true })
    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('keydown', onKeyDown)
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('keydown', onKeyDown)
    }
  }, [isMobile, pinAnchor, reportAtBottom, scheduleCardWindow, scrollToBottom])

  const lastIndex = messages.length - 1
  // 酒馆展示侧正则：按消息所属角色卡取脚本，缺省用会话当前角色的卡。
  // 会话缓存里的 st 对象保持稳定，因此脚本数组的引用也不变，Markdown 的 memo 有效。
  const stScriptsFor = useMemo(() => {
    const st = session.st
    if (!st || st.flags?.regex_display === false) {
      return (_characterId?: string) => undefined
    }
    const fallback = st.regex_scripts ?? []
    const byCharacter = st.by_character ?? {}
    const globalScripts = st.regex_scripts_global ?? []
    // 作者脚本面板：正文里的占位符正则只产出“脚本未启动”兜底文案，
    // 真正的面板在消息下方由 AuthorPanelFrame 渲染。这里先移除占位符，
    // 避免用户同时看到误导性的兜底提示和完整面板。
    const authorTokens = (st.panels ?? [])
      .filter((panel) => panel.author && panel.token)
      .map((panel) => panel.token)
    const authorRemovals = authorTokens.map((token) => ({
      scriptName: 'FlyAI 作者面板占位符',
      findRegex: token,
      replaceString: '',
      placement: [2],
      markdownOnly: true,
      // 只用于消息正文；状态面板渲染必须先过滤掉，否则会把占位符删空
      flyaiAuthorRemoval: true,
    }))
    // 每个角色缓存合并后的数组，避免每次渲染新建数组使 WeakMap 编译缓存失效
    const mergedByCharacter = new Map<string, ReturnType<typeof mergeRegexScripts>>()
    return (characterId?: string) => {
      const key = characterId ?? ''
      const cached = mergedByCharacter.get(key)
      if (cached) {
        return cached.length > 0 ? cached : undefined
      }
      const own = characterId ? byCharacter[characterId] : undefined
      const local = own && own.length > 0 ? own : fallback
      // 顺序：作者面板移除 → 预设全局正则 → 角色卡正则
      const scripts = mergeRegexScripts(globalScripts, local)
      const merged = authorRemovals.length > 0 ? [...authorRemovals, ...scripts] : scripts
      mergedByCharacter.set(key, merged)
      return merged.length > 0 ? merged : undefined
    }
  }, [session.st])
  // 酒馆卡 MVU：每条消息优先用自己的变量快照，旧消息回退到会话当前状态。
  // 只用于展开展示侧变量宏，不影响存储原文与复制/朗读。
  const stVariablesFor = useMemo(() => {
    const mvu = session.st?.mvu
    if (!mvu?.enabled) {
      return (_message: { statData?: Record<string, unknown> }) => undefined
    }
    const current = mvu.stat_data
    return (message: { statData?: Record<string, unknown> }) =>
      message.statData ?? current
  }, [session.st])
  // 酒馆卡 HTML：后端已按用户开关算好；关闭时保持旧的转义文本行为。
  const stHtml = useMemo<MarkdownRenderOptions | undefined>(() => {
    const st = session.st
    if (!st || st.flags?.html === false || !st.html?.enabled) {
      return undefined
    }
    return {
      htmlEnabled: true,
      externalImages: !!st.html.external_images,
      imageProxy: !!st.html.image_proxy && !!st.flags?.image_proxy,
      jsSandbox: st.flags?.js_sandbox === true,
    }
  }, [session.st])
  // 卡内脚本可读取当前角色名/头像；头像源随 doc 进入 CSP img-src。
  const cardCharacter = useMemo(() => {
    const name = session.characterName
    const avatar = session.characterAvatar
    return name || avatar ? { name, avatar } : undefined
  }, [session.characterName, session.characterAvatar])
  // 展示侧正则替换串里的 {{char}}/{{user}}/{{group}}
  const macroNames = useMemo(
    () => ({
      char: session.characterName,
      user: session.userName,
      group: (session.members ?? [])
        .filter((member) => !member.is_user)
        .map((member) => member.name)
        .filter(Boolean),
    }),
    [session.characterName, session.userName, session.members]
  )
  // 卡片能力由后端按管理员配置 + 用户开关 + 权限等级算好；缺省全部关闭。
  // 会话缓存里的 st 对象保持稳定，因此能力的引用也不变，消息组件 memo 有效。
  const cardFeatures = useMemo<CardAppCapabilities>(
    () => ({
      actions: session.st?.flags?.card_actions === true,
      write: session.st?.flags?.card_write === true,
      net: session.st?.flags?.net_proxy === true,
    }),
    [session.st]
  )
  const cardWriteContext = (session.st?.write_context ?? null) as CardAppWriteContext | null
  const authorMessages = useMemo(
    () => authorRuntimeMessages(messages),
    [messages]
  )
  const cardChatMetadata =
    (session.st?.author as { chat_metadata?: Record<string, unknown> } | undefined)
      ?.chat_metadata ?? null
  const cardChat = useMemo(
    () => ({
      chatId: session.id,
      userName: session.userName ?? '',
      characterName: session.characterName ?? '',
      characterAvatar: session.characterAvatar ?? '',
      messages: authorMessages.map((item) => ({
        id: item.id,
        role: item.role,
        name: item.name,
        text: item.text,
        statData: item.statData as Record<string, unknown> | null | undefined,
        extra: item.extra,
      })),
      metadata: cardChatMetadata,
    }),
    [
      session.id,
      session.userName,
      session.characterName,
      session.characterAvatar,
      authorMessages,
      cardChatMetadata,
    ]
  )
  const uploadRetryId = getUploadRetryId(messages, streaming)
  // 群聊窗口由后端按座位分别应答，暂不支持编辑/重新生成；只读会话同理。
  const editable = !session.readOnly && session.threadKind !== 'group'
  const renderMessage = (message: Message, index: number) =>
    message.role === 'tombstone' ? (
      <TombstoneNotice
        key={message.id}
        sessionId={session.id}
        message={message}
        isFirst={index === 0}
        busy={streaming}
      />
    ) : message.role === 'user' ? (
      <UserMessage
        key={message.id}
        sessionId={session.id}
        message={message}
        retryUploadId={uploadRetryId}
        isFirst={index === 0}
        isLast={index === lastIndex || index === lastIndex - 1}
        busy={streaming}
        editable={editable}
        versions={versions.get(message.id) ?? EMPTY_VERSIONS}
        onSelectVersion={selectVersion}
      />
    ) : (
      <AssistantMessage
        key={message.id}
        sessionId={session.id}
        message={message}
        isLast={index === lastIndex}
        renderCards={index >= cardRange.start && index < cardRange.end}
        streaming={streaming && index === lastIndex}
        busy={streaming}
        showSpeaker={session.threadKind === 'group'}
        editable={editable}
        versions={versions.get(message.id) ?? EMPTY_VERSIONS}
        onSelectVersion={selectVersion}
        stScripts={stScriptsFor(message.characterId ?? session.characterId)}
        stDepth={lastIndex - index}
        stHtml={stHtml}
        stVariables={stVariablesFor(message)}
        stPanels={session.st?.panels}
        stAuthor={session.st?.author}
        stAuthorMessages={authorMessages}
        cardFeatures={cardFeatures}
        cardWriteContext={cardWriteContext}
        threadId={session.threadId}
      />
    )
  return (
    <MarkdownMacroNamesContext.Provider value={macroNames}>
      <ScrollToBottomContext.Provider value={scrollToBottom}>
        <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <CardAppChatContext.Provider value={cardChat}>
          <CardAppCharacterContext.Provider value={cardCharacter}>
            <div ref={contentRef} className={styles.column}>
              {messages.map((message, index) => {
                if (!virtualizeRows) {
                  return renderMessage(message, index)
                }
                const mounted =
                  index >= rowRange.start && index < rowRange.end
                return (
                  <div
                    key={message.id}
                    data-message-index={index}
                    style={
                      mounted
                        ? undefined
                        : {
                            height:
                              rowHeightsRef.current.get(message.id) ??
                              ROW_ESTIMATE_HEIGHT,
                          }
                    }
                  >
                    {mounted ? renderMessage(message, index) : null}
                  </div>
                )
              })}
            </div>
          </CardAppCharacterContext.Provider>
          </CardAppChatContext.Provider>
        </div>
        {footer}
      </div>
      </ScrollToBottomContext.Provider>
    </MarkdownMacroNamesContext.Provider>
  )
}
