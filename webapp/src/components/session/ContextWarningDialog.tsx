import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { reloadSession, useChatStore } from '../../services/chat/store.js'
import { useContextWarning } from '../../services/chat/contextWarning.js'
import { compactSession } from '../../services/flyai/sessions.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import styles from './ContextWarningDialog.module.css'

/**
 * 上下文过长提示：建议压缩早期对话、清理历史或开启新对话。
 * 后端超过硬上限后的自动截断对用户不可见，这里不提及。
 */
export const ContextWarningDialog = () => {
  const t = useTranslate()
  const warning = useContextWarning((state) => state.warning)
  const dismiss = useContextWarning((state) => state.dismiss)
  const activeId = useChatStore((state) => state.activeId)
  const session = useChatStore((state) =>
    state.activeId === null ? undefined : state.sessionCache[state.activeId]
  )
  const [busy, setBusy] = useState(false)

  if (!warning) {
    return null
  }

  const compact = async () => {
    if (!activeId || busy) {
      return
    }
    setBusy(true)
    try {
      await compactSession(activeId, session?.threadId)
      await reloadSession(activeId)
      dismiss()
      showToast(t('sessionContextCompactDone'))
    } catch {
      showToast({ key: 'contextWarningCompactFailed', type: 'error' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={t('contextWarningTitle')}
      closable
      onClose={dismiss}
      footer={
        <>
          <Button variant="outlined" disabled={busy} onClick={dismiss}>
            {t('contextWarningDismiss')}
          </Button>
          <Button disabled={busy || !activeId} onClick={() => void compact()}>
            {busy ? t('sessionContextCompacting') : t('sessionContextCompactAction')}
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        <p>
          {t('contextWarningBody', {
            count: warning.chars.toLocaleString(),
            threshold: warning.threshold.toLocaleString(),
          })}
        </p>
        <p>{t('contextWarningCompactHint')}</p>
      </div>
    </Modal>
  )
}
