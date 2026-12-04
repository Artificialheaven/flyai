import clsx from 'clsx'
import { memo, useEffect, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react'
import { create } from 'zustand'
import { translate, useTranslate } from '../../i18n/index.js'
import {
  IconCheckOutline16,
  IconDownloadOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconRightUpOutline14,
  IconTrashOutline16,
} from '../base/icons.js'
import {
  pinSession,
  renameSession,
  selectSession,
} from '../../services/chat/store.js'
import { FlyApiError } from '../../services/flyai/client.js'
import {
  exportSessionJson,
  exportSessionMarkdown,
  exportSessionZip,
} from '../../services/flyai/transfer.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import { showToast } from '../base/toastState.js'
import { closeMobileSider, useMobileSider } from './mobileSiderState.js'
import { hapticTap } from '../../services/haptics.js'
import styles from './SessionItem.module.css'

/** 左滑露出的操作区宽度（3 × 56px），与 CSS 保持一致 */
const ACTION_WIDTH = 168
/** 手势判定：横向位移先到这么多像素才进入滑动 */
const SWIPE_START = 8

/** 同一时间只展开一行快捷操作 */
const useSwipeRow = create<{ openId: string | null }>(() => ({ openId: null }))

useMobileSider.subscribe((state) => {
  if (!state.open && !state.dragging && useSwipeRow.getState().openId !== null) {
    useSwipeRow.setState({ openId: null })
  }
})

const runExport = (task: Promise<void>) => {
  void task.catch((error: unknown) => {
    const message =
      error instanceof FlyApiError
        ? error.message
        : error instanceof Error
          ? error.message
          : translate('unknownError')
    showToast({ key: 'exportSessionFailed', params: { message }, type: 'error' })
  })
}

export const SessionItem = memo(function SessionItem({
  session,
  active,
  onDelete,
  snippet,
  matchCount,
  selecting = false,
  selected = false,
  onToggleSelect,
  onOpen,
}: {
  session: SessionSummary
  active: boolean
  onDelete: () => void
  /** 搜索命中片段（搜索模式） */
  snippet?: string
  matchCount?: number
  /** 批量选择模式：点击切换选中而不是跳转 */
  selecting?: boolean
  selected?: boolean
  onToggleSelect?: () => void
  /** 打开会话后的附加动作（如退出搜索） */
  onOpen?: () => void
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const displayTitle = session.title || t('untitledChat')
  const openId = useSwipeRow((state) => state.openId)
  const revealed = openId === session.id
  const [dragOffset, setDragOffset] = useState<number | null>(null)
  const gesture = useRef<{
    startX: number
    startY: number
    lastX: number
    lastTime: number
    velocityX: number
    offset: number
    horizontal: boolean
    haptic: boolean
  } | null>(null)
  const suppressClick = useRef(false)

  useEffect(() => {
    if (selecting && useSwipeRow.getState().openId === session.id) {
      useSwipeRow.setState({ openId: null })
    }
  }, [selecting, session.id])

  const closeActions = () => {
    if (useSwipeRow.getState().openId === session.id) {
      useSwipeRow.setState({ openId: null })
    }
  }

  const onTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (selecting || event.touches.length !== 1) {
      gesture.current = null
      return
    }
    const clientX = event.touches[0].clientX
    gesture.current = {
      startX: clientX,
      startY: event.touches[0].clientY,
      lastX: clientX,
      lastTime: performance.now(),
      velocityX: 0,
      offset: revealed ? -ACTION_WIDTH : 0,
      horizontal: false,
      haptic: false,
    }
  }

  const onTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    const drag = gesture.current
    if (!drag || event.touches.length !== 1) {
      return
    }
    const clientX = event.touches[0].clientX
    const now = performance.now()
    const dx = clientX - drag.startX
    const dy = event.touches[0].clientY - drag.startY
    if (!drag.horizontal) {
      // 纵向滚动优先；横向滑动超过阈值才接管（已展开时右滑可收回）
      if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) {
        gesture.current = null
        return
      }
      if (Math.abs(dx) < SWIPE_START) {
        return
      }
      drag.horizontal = true
    }
    const dt = now - drag.lastTime
    if (dt > 0) {
      const instant = (clientX - drag.lastX) / dt
      drag.velocityX = drag.velocityX === 0 ? instant : drag.velocityX * 0.4 + instant * 0.6
      drag.lastX = clientX
      drag.lastTime = now
    }
    drag.offset = Math.max(-ACTION_WIDTH, Math.min(0, drag.offset + dx))
    drag.startX = clientX
    setDragOffset(drag.offset)
    if (!drag.haptic && drag.offset < -ACTION_WIDTH / 2) {
      drag.haptic = true
      hapticTap()
    }
  }

  const finishSwipe = () => {
    const drag = gesture.current
    gesture.current = null
    setDragOffset(null)
    if (!drag || !drag.horizontal) {
      return
    }
    suppressClick.current = true
    window.setTimeout(() => {
      suppressClick.current = false
    }, 400)
    const recentVelocity = performance.now() - drag.lastTime <= 100 ? drag.velocityX : 0
    const open =
      recentVelocity <= -0.35
        ? drag.offset < -20
        : recentVelocity >= 0.35
          ? false
          : drag.offset < -ACTION_WIDTH / 2
    useSwipeRow.setState({ openId: open ? session.id : null })
    if (open) {
      hapticTap()
    }
  }

  if (editing) {
    const finish = (title: string) => {
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <input
        className={styles.renameInput}
        defaultValue={displayTitle}
        autoFocus
        onFocus={(event) => event.target.select()}
        onBlur={(event) => finish(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            finish(event.currentTarget.value)
          } else if (event.key === 'Escape') {
            setEditing(false)
          }
        }}
      />
    )
  }

  const translate = dragOffset !== null ? dragOffset : revealed ? -ACTION_WIDTH : 0

  return (
    <div className={styles.swipeWrap} data-sider-item>
      {selecting ? null : (
        <div
          className={clsx(
            styles.swipeActions,
            (revealed || dragOffset !== null) && styles.swipeActionsVisible
          )}
          aria-hidden={!revealed}
        >
          <button
            type="button"
            className={clsx(styles.swipeAction, styles.swipePin)}
            onClick={(event) => {
              event.stopPropagation()
              closeActions()
              pinSession(session.id, !session.pinned)
            }}
          >
            <IconRightUpOutline14 />
            <span>
              {session.pinned
                ? t('sessionItemMenuUnpinOption')
                : t('sessionItemMenuPinOption')}
            </span>
          </button>
          <button
            type="button"
            className={clsx(styles.swipeAction, styles.swipeRename)}
            onClick={(event) => {
              event.stopPropagation()
              closeActions()
              setEditing(true)
            }}
          >
            <IconEditOutline16 />
            <span>{t('sessionItemMenuRenameOption')}</span>
          </button>
          <button
            type="button"
            className={clsx(styles.swipeAction, styles.swipeDelete)}
            onClick={(event) => {
              event.stopPropagation()
              closeActions()
              onDelete()
            }}
          >
            <IconTrashOutline16 />
            <span>{t('delete')}</span>
          </button>
        </div>
      )}
      <div
      className={clsx(
        styles.item,
        active && styles.active,
        selecting && selected && styles.selected,
        snippet !== undefined && styles.withSubtitle,
        dragOffset !== null && styles.swiping
      )}
      style={translate !== 0 ? { transform: `translateX(${translate}px)` } : undefined}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={finishSwipe}
      onTouchCancel={finishSwipe}
      onClick={() => {
        if (suppressClick.current) {
          suppressClick.current = false
          return
        }
        if (revealed || dragOffset !== null) {
          closeActions()
          return
        }
        if (selecting) {
          onToggleSelect?.()
          return
        }
        selectSession(session.id)
        onOpen?.()
        closeMobileSider()
      }}
    >
      {selecting ? (
        <span className={clsx(styles.check, selected && styles.checkOn)}>
          {selected ? <IconCheckOutline16 /> : null}
        </span>
      ) : null}
      <div className={styles.text}>
        <div className={styles.title}>{displayTitle}</div>
        {snippet !== undefined ? <div className={styles.subtitle}>{snippet}</div> : null}
      </div>
      {matchCount !== undefined ? (
        <span className={styles.match}>{t('searchSessionsMatchCount', { count: matchCount })}</span>
      ) : null}
      {selecting ? null : (
        <div className={styles.action} onClick={(event) => event.stopPropagation()}>
          <Menu
            options={[
              {
                key: 'rename',
                label: t('sessionItemMenuRenameOption'),
                icon: <IconEditOutline16 />,
                onSelect: () => setEditing(true),
              },
              {
                key: 'pin',
                label: session.pinned
                  ? t('sessionItemMenuUnpinOption')
                  : t('sessionItemMenuPinOption'),
                icon: <IconRightUpOutline14 />,
                onSelect: () => pinSession(session.id, !session.pinned),
              },
              {
                key: 'export-json',
                label: t('exportJsonLabel'),
                icon: <IconDownloadOutline16 />,
                onSelect: () => runExport(exportSessionJson(session.id, displayTitle)),
              },
              {
                key: 'export-markdown',
                label: t('exportMarkdownLabel'),
                icon: <IconDownloadOutline16 />,
                onSelect: () => runExport(exportSessionMarkdown(session.id, displayTitle)),
              },
              {
                key: 'export-zip',
                label: t('exportZipLabel'),
                icon: <IconDownloadOutline16 />,
                onSelect: () => runExport(exportSessionZip(session.id, displayTitle)),
              },
              {
                key: 'delete',
                label: t('delete'),
                icon: <IconTrashOutline16 />,
                danger: true,
                onSelect: onDelete,
              },
            ]}
          >
            {({ toggle }) => (
              <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} onClick={toggle} />
            )}
          </Menu>
        </div>
      )}
      </div>
    </div>
  )
})