import clsx from 'clsx'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  IconAtOutline16,
  IconGlobeLanguageOutline14,
  IconPaperclipOutline16,
  IconPhotoOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
  IconUsersOutline16,
} from '../base/icons.js'
import { setSearch, setThinking, useSettings } from '../../services/settings.js'
import { useIsMobile } from '../../app/viewport.js'
import { mentionTargets, sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  useDrafts,
} from '../../services/chat/drafts.js'
import { executeExtensionSlash } from '../../services/extensions/hostManager.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import { Tooltip } from '../base/Tooltip.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { showToast } from '../base/toastState.js'
import { ACCEPT, useUploads } from '../../services/attachments.js'
import { isGallerySupported } from '../../services/pocGallery.js'
import { DraftAttachments } from './DraftAttachments.js'
import { GalleryPicker } from './GalleryPicker.js'
import { resolveEnterAction } from './enterKey.js'
import { useVoiceInput } from './useVoiceInput.js'
import { VoiceButton } from './VoiceButton.js'
import { Spectrum } from './Spectrum.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './ChatInput.module.css'

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 语音输入 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const Input = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  /** Ctrl/Cmd+Enter 在 textarea 里不会自动换行，需要手动插入并移动光标 */
  const insertNewline = () => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    setText(current.slice(0, start) + '\n' + current.slice(end))
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + 1, start + 1)
    })
  }
  const draftReady = useUploads((state) => prepareDraftMessage(draft, state.tasks) !== null)
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const thinking = useSettings((state) => state.thinking)
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const search = useSettings((state) => state.search)
  const enterToSend = useSettings((state) => state.enterToSend)
  // 群聊窗口：点名与随机发言顺序开关
  const group = useChatStore(
    (state) => sessionId !== null && state.sessionCache[sessionId]?.threadKind === 'group'
  )
  const members = useChatStore((state) =>
    sessionId === null ? undefined : state.sessionCache[sessionId]?.members
  )
  const threads = useChatStore((state) =>
    sessionId === null ? undefined : state.sessionCache[sessionId]?.threads
  )
  const threadId = useChatStore((state) =>
    sessionId === null ? undefined : state.sessionCache[sessionId]?.threadId
  )
  const [shuffle, setShuffle] = useState(false)
  const [galleryOpen, setGalleryOpen] = useState(false)
  const mentionable = useMemo(() => {
    if (!group) {
      return []
    }
    const thread = threads?.find((item) => item.id === threadId)
    return (members ?? []).filter(
      (member) => !member.is_user && (!thread || thread.memberIds.includes(member.id))
    )
  }, [group, members, threads, threadId])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const toggles = togglesRef.current
    if (!toggles) {
      return
    }

    const updateLabels = () => {
      toggles.classList.remove(styles.collapsedToggles)
      toggles.classList.toggle(styles.collapsedToggles, toggles.scrollWidth > toggles.clientWidth)
    }

    updateLabels()
    const observer = new ResizeObserver(updateLabels)
    observer.observe(toggles)
    return () => observer.disconnect()
  }, [t])

  const acceptFiles = (files: File[]) => {
    if (files.length === 0 || useChatStore.getState().importingHistory) {
      return
    }
    // 超限图片先在浏览器内压缩（异步），失败时整批不添加并提示
    void addDraftFiles(sessionId, files)
      .then((error) => {
        if (error) {
          showToast(error)
        }
      })
      .catch(() => showToast({ key: 'uploadCompressFailed' }))
  }
  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        retryDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )
  const dragging = useFileDrop(acceptFiles)

  /** 转写结果插入到光标处，并把光标移到插入内容之后 */
  const voice = useVoiceInput((transcript) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    setText(current.slice(0, start) + transcript + current.slice(end))
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + transcript.length, start + transcript.length)
    })
  })

  /** 把「@角色名 」插到光标处；发送时由 store 解析成本轮的点名目标 */
  const insertMention = (name: string) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    const token = `@${name} `
    setText(current.slice(0, start) + token + current.slice(end))
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + token.length, start + token.length)
    })
  }

  // 欢迎页导入后会话 ID 不变，不能依赖卸载取消语音；订阅开始事件也覆盖快速完成的导入。
  const cancelVoice = voice.cancel
  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.importingHistory && !previous.importingHistory) {
          cancelVoice()
        }
      }),
    [cancelVoice]
  )

  // 移动端录音时用频谱替代输入框内容
  const recording = voice.status === 'recording'

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && voice.status === 'idle' && draftReady

  const send = async () => {
    if (
      useChatStore.getState().importingHistory ||
      voice.status !== 'idle' ||
      !prepareDraftMessage(getDraft(sessionId), useUploads.getState().tasks)
    ) {
      return
    }
    const slashText = getDraft(sessionId).text.trim()
    if (slashText.startsWith('/')) {
      try {
        if (await executeExtensionSlash(slashText, sessionId || '')) {
          setDraftText(sessionId, '')
          return
        }
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error))
        return
      }
    }
    // 文本与图片由提交动作读取最新快照，不使用上一次渲染的草稿；
    // 新会话需要先在后端建壳，无法同步返回结果。
    void sendMessage(
      sessionId,
      sessionId !== null && group
        ? {
            targetMemberIds: mentionTargets(sessionId, getDraft(sessionId).text),
            shuffleSpeakers: shuffle,
          }
        : undefined
    )
    stopReadAloud()
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }

  return (
    <div
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <DraftAttachments items={attachments} onRetry={retryFile} onRemove={removeFile} />
      <div className={styles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          data-chat-input
          className={clsx(styles.textarea, recording && isMobile && styles.textareaHidden)}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onMouseDown={(event) => {
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onKeyDown={(event) => {
            const action = resolveEnterAction(
              {
                key: event.key,
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
                shiftKey: event.shiftKey,
                isComposing: event.nativeEvent.isComposing,
              },
              enterToSend
            )
            if (action === 'send') {
              event.preventDefault()
              void send()
            } else if (action === 'newline') {
              event.preventDefault()
              insertNewline()
            }
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
        />
        {recording && isMobile ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={styles.functionRow}>
        {/* 深度思考 / 智能搜索开关，tooltip 在按钮上方 */}
        <div ref={togglesRef} className={styles.toggles}>
          <Tooltip content={t('deactivatedThinkTooltip')}>
            <button
              type="button"
              className={clsx(styles.toggle, thinking && styles.selected)}
              aria-label={t('thinkingSwitch')}
              aria-pressed={thinking}
              onClick={() => setThinking(!thinking)}
            >
              <IconThinkOutline14 />
              <span className={styles.toggleLabel}>{t('thinkingSwitch')}</span>
            </button>
          </Tooltip>
          <Tooltip content={t('deactivatedSearchTooltip')}>
            <button
              type="button"
              className={clsx(styles.toggle, search && styles.selected)}
              aria-label={t('search')}
              aria-pressed={search}
              onClick={() => setSearch(!search)}
            >
              <IconGlobeLanguageOutline14 />
              <span className={styles.toggleLabel}>{t('search')}</span>
            </button>
          </Tooltip>
          {group ? (
            <>
              <Menu
                options={mentionable.map((member) => ({
                  key: member.id,
                  label: member.name,
                  icon: <IconAtOutline16 />,
                  onSelect: () => insertMention(member.name),
                }))}
              >
                {({ open, toggle }) => (
                  <button
                    type="button"
                    className={clsx(styles.toggle, open && styles.selected)}
                    aria-label={t('groupMention')}
                    title={t('groupMention')}
                    onClick={toggle}
                  >
                    <IconAtOutline16 />
                    <span className={styles.toggleLabel}>{t('groupMention')}</span>
                  </button>
                )}
              </Menu>
              <button
                type="button"
                className={clsx(styles.toggle, shuffle && styles.selected)}
                aria-label={t('groupShuffle')}
                aria-pressed={shuffle}
                onClick={() => setShuffle(!shuffle)}
              >
                <IconUsersOutline16 />
                <span className={styles.toggleLabel}>{t('groupShuffle')}</span>
              </button>
            </>
          ) : null}
        </div>
        <div className={styles.right}>
          <VoiceButton
            status={voice.status}
            disabled={!voice.available}
            seconds={voice.seconds}
            onClick={() => {
              if (voice.status !== 'idle' || !useChatStore.getState().importingHistory) {
                void voice.toggle()
              }
            }}
          />
          {isGallerySupported() ? (
            <IconButton
              size="m"
              icon={<IconPhotoOutline16 />}
              tooltip={t('galleryOpen')}
              disabled={importingHistory}
              onClick={() => setGalleryOpen(true)}
            />
          ) : null}
          <IconButton
            size="m"
            tone="primary"
            icon={<IconPaperclipOutline16 />}
            tooltip={t('uploadFile')}
            disabled={importingHistory}
            onClick={() => fileInputRef.current?.click()}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {streaming && sessionId ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => {
                stopReadAloud()
                stopReply(sessionId)
              }}
            >
              <IconStopFill16 />
            </button>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
      </div>
      {dragging ? <DragMask /> : null}
      {galleryOpen ? (
        <GalleryPicker onClose={() => setGalleryOpen(false)} onPick={acceptFiles} />
      ) : null}
    </div>
  )
}
