import { useTranslate } from '../../i18n/index.js'
import { Button } from './Button.js'
import { Modal } from './Modal.js'
import { settleConfirm, useConfirmDialog } from './confirmState.js'

/** 全局异步确认弹窗：供扩展宿主、设置页等替代原生 window.confirm。 */
export const ConfirmDialog = () => {
  const t = useTranslate()
  const current = useConfirmDialog((state) => state.current)
  if (!current) {
    return null
  }
  return (
    <Modal
      title={t('confirm')}
      onClose={() => settleConfirm(false)}
      footer={
        <>
          <Button variant="outlined" size="m" onClick={() => settleConfirm(false)}>
            {t('cancel')}
          </Button>
          <Button size="m" onClick={() => settleConfirm(true)}>
            {t('confirm')}
          </Button>
        </>
      }
    >
      <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 14, lineHeight: 1.6 }}>
        {current.message}
      </div>
    </Modal>
  )
}
