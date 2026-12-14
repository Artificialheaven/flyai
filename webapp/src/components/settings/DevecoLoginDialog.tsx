import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  activateProvider,
  applyDevecoModels,
  devecoLoginComplete,
  devecoLoginJwt,
  devecoLoginStart,
  devecoLoginStatus,
  exportDevecoAccount,
  listDevecoAccounts,
  logoutDeveco,
  type DevecoAccount,
  type DevecoLoginStatus,
  type DevecoModel,
} from '../../services/flyai/admin.js'
import { FlyApiError } from '../../services/flyai/client.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import styles from './DevecoLoginDialog.module.css'

type Phase = 'idle' | 'waiting' | 'models'

const errorText = (error: unknown) =>
  error instanceof FlyApiError
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error)

/** 华为 DevEco Code：浏览器 OAuth / 回调地址粘贴 / JWT 导入，然后挑选模型落库。 */
export const DevecoLoginDialog = ({
  onClose,
  onDone,
}: {
  onClose: () => void
  onDone: () => void
}) => {
  const t = useTranslate()
  const [phase, setPhase] = useState<Phase>('idle')
  const [busy, setBusy] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState('')
  const [loginId, setLoginId] = useState('')
  const [loginUrl, setLoginUrl] = useState('')
  const [account, setAccount] = useState<DevecoAccount | null>(null)
  const [accounts, setAccounts] = useState<DevecoAccount[]>([])
  const [models, setModels] = useState<DevecoModel[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [callbackUrl, setCallbackUrl] = useState('')
  const [jwt, setJwt] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [manualToken, setManualToken] = useState('')
  const timer = useRef<number | null>(null)
  const pollRef = useRef<(id: string) => void>(() => {})

  const stopPolling = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }

  useEffect(() => stopPolling, [])

  const refreshAccounts = async () => {
    try {
      const result = await listDevecoAccounts()
      setAccounts(result.accounts ?? [])
    } catch {
      // 未登录/旧后端时忽略
    }
  }

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      try {
        return document.execCommand('copy')
      } catch {
        return false
      } finally {
        area.remove()
      }
    }
  }

  const copyState = async (accountId: string) => {
    try {
      const result = await exportDevecoAccount(accountId)
      if (await copyText(result.token)) {
        setManualToken('')
        showToast({ key: 'devecoExportCopied' })
      } else {
        setManualToken(result.token)
        showToast({ key: 'devecoExportManual' })
      }
    } catch (failure) {
      setError(t('devecoApplyFailed', { message: errorText(failure) }))
    }
  }

  const logoutAccount = async (accountId: string) => {
    try {
      await logoutDeveco(accountId)
      await refreshAccounts()
    } catch (failure) {
      setError(t('devecoApplyFailed', { message: errorText(failure) }))
    }
  }

  const accept = (result: DevecoLoginStatus) => {
    if (result.status === 'success') {
      stopPolling()
      const next = result.account ?? null
      const list = result.models ?? []
      setAccount(next)
      setModels(list)
      setSelected(list.map((item) => item.id))
      setPhase('models')
      setError('')
      void refreshAccounts()
      return true
    }
    if (result.status === 'error') {
      stopPolling()
      setError(result.error || t('devecoLoginFailed', { message: '' }))
      setPhase('idle')
      return true
    }
    return false
  }

  const schedule = (id: string) => {
    stopPolling()
    timer.current = window.setTimeout(() => pollRef.current(id), 1500)
  }

  pollRef.current = async (id: string) => {
    try {
      const result = await devecoLoginStatus(id)
      if (!accept(result)) {
        schedule(id)
      }
    } catch (failure) {
      stopPolling()
      setError(t('devecoLoginFailed', { message: errorText(failure) }))
      setPhase('idle')
    }
  }

  const start = async () => {
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await devecoLoginStart()
      setLoginId(result.login_id)
      setLoginUrl(result.url)
      setPhase('waiting')
      schedule(result.login_id)
    } catch (failure) {
      setError(t('devecoLoginFailed', { message: errorText(failure) }))
    } finally {
      setBusy(false)
    }
  }

  // 弹窗打开即准备回调会话，用户点击时同步 window.open，避免被拦截
  useEffect(() => {
    void refreshAccounts()
    void start()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const complete = async () => {
    if (busy || !loginId || !callbackUrl.trim()) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await devecoLoginComplete(loginId, callbackUrl.trim())
      accept(result)
    } catch (failure) {
      setError(t('devecoLoginFailed', { message: errorText(failure) }))
    } finally {
      setBusy(false)
    }
  }

  const importJwt = async () => {
    if (busy || !jwt.trim()) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await devecoLoginJwt(jwt.trim())
      accept(result)
    } catch (failure) {
      setError(t('devecoLoginFailed', { message: errorText(failure) }))
    } finally {
      setBusy(false)
    }
  }

  const apply = async () => {
    if (!account || selected.length === 0 || applying) {
      return
    }
    setApplying(true)
    setError('')
    try {
      const result = await applyDevecoModels({
        account_id: account.account_id,
        model_ids: selected,
      })
      if (result.providers[0]) {
        try {
          await activateProvider(result.providers[0])
        } catch {
          // 添加成功但设为当前模型失败不阻塞
        }
      }
      showToast({ key: 'devecoApplySuccess', params: { count: result.providers.length } })
      onDone()
    } catch (failure) {
      setError(t('devecoApplyFailed', { message: errorText(failure) }))
    } finally {
      setApplying(false)
    }
  }

  const toggle = (id: string) => {
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    )
  }

  const expires = account?.expires
    ? new Date(account.expires).toLocaleString()
    : ''

  return (
    <Modal
      title={t('devecoProviderTitle')}
      className={styles.dialog}
      mainClassName={styles.main}
      closable={!applying}
      onClose={() => {
        stopPolling()
        onClose()
      }}
      footer={
        phase === 'models' ? (
          <>
            <Button variant="outlined" size="m" onClick={onClose} disabled={applying}>
              {t('cancel')}
            </Button>
            <Button size="m" disabled={applying || selected.length === 0} onClick={() => void apply()}>
              {t('devecoAddSelected', { count: selected.length })}
            </Button>
          </>
        ) : (
          <Button variant="outlined" size="m" onClick={onClose}>
            {t('cancel')}
          </Button>
        )
      }
    >
      {accounts.length > 0 ? (
        <div className={styles.accounts}>
          <div className={styles.accountsTitle}>{t('devecoAccountsTitle')}</div>
          {accounts.map((item) => (
            <div key={item.account_id} className={styles.accountRow}>
              <span className={styles.accountMain}>
                <span className={styles.accountName}>{item.username || item.account_id}</span>
                <span className={styles.accountMeta}>
                  {item.expires
                    ? t('devecoAccountExpires', {
                        time: new Date(item.expires).toLocaleString(),
                      })
                    : ''}
                </span>
              </span>
              <Button
                size="s"
                variant="outlined"
                onClick={() => void copyState(item.account_id)}
              >
                {t('devecoCopyState')}
              </Button>
              <Button
                size="s"
                variant="outlined"
                onClick={() => void logoutAccount(item.account_id)}
              >
                {t('devecoLogoutAccount')}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      {manualToken ? (
        <div className={styles.advanced}>
          <p className={styles.hint}>{t('devecoExportManualHint')}</p>
          <textarea
            className={styles.textarea}
            readOnly
            value={manualToken}
            onFocus={(event) => event.currentTarget.select()}
          />
        </div>
      ) : null}
      {phase !== 'models' ? (
        <>
          <div className={styles.providerHead}>
            <span className={styles.providerName}>{t('devecoProviderHuawei')}</span>
            <span className={styles.badge}>{t('devecoUnofficial')}</span>
          </div>
          <p className={styles.hint}>{t('devecoProviderDesc')}</p>
          <Button
            size="m"
            disabled={busy || !loginUrl}
            onClick={() => {
              if (loginUrl) {
                window.open(loginUrl, '_blank', 'noopener,noreferrer')
                if (loginId) {
                  schedule(loginId)
                }
              }
            }}
          >
            {t('devecoLoginOpen')}
          </Button>
          {phase === 'waiting' ? (
            <div className={styles.waiting}>
              <span className={styles.spinner} />
              <span>{t('devecoLoginWaiting')}</span>
            </div>
          ) : null}
          {loginUrl ? (
            <a className={styles.link} href={loginUrl} target="_blank" rel="noreferrer">
              {t('devecoOpenLink')}
            </a>
          ) : null}
          {error ? <div className={styles.error}>{error}</div> : null}

          <button
            type="button"
            className={styles.advancedToggle}
            onClick={() => setShowAdvanced((prev) => !prev)}
          >
            {showAdvanced ? '▾ ' : '▸ '}
            {t('devecoAdvanced')}
          </button>
          {showAdvanced ? (
            <div className={styles.advanced}>
              <p className={styles.hint}>{t('devecoLoginTimeoutHint')}</p>
              <div className={styles.inputRow}>
                <input
                  className={styles.input}
                  value={callbackUrl}
                  placeholder={t('devecoCallbackPlaceholder')}
                  onChange={(event) => setCallbackUrl(event.target.value)}
                />
                <Button
                  variant="outlined"
                  size="m"
                  disabled={busy || !loginId || !callbackUrl.trim()}
                  onClick={() => void complete()}
                >
                  {t('devecoCallbackConfirm')}
                </Button>
              </div>
              <div className={styles.divider}>{t('devecoAdvancedOr')}</div>
              <textarea
                className={styles.textarea}
                value={jwt}
                placeholder={t('devecoJwtPlaceholder')}
                onChange={(event) => setJwt(event.target.value)}
              />
              <Button
                variant="outlined"
                size="m"
                disabled={busy || !jwt.trim()}
                onClick={() => void importJwt()}
              >
                {t('devecoJwtConfirm')}
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <p className={styles.hint}>
            {t('devecoLoginSuccess', {
              user: account?.username || account?.account_id || '-',
            })}
            {expires ? ` · ${t('devecoAccountExpires', { time: expires })}` : ''}
          </p>
          <p className={styles.hint}>{t('devecoSelectModels')}</p>
          <div className={styles.list}>
            {models.map((model) => (
              <label key={model.id} className={styles.row}>
                <input
                  type="checkbox"
                  checked={selected.includes(model.id)}
                  disabled={applying}
                  onChange={() => toggle(model.id)}
                />
                <span className={styles.rowMain}>
                  <span className={styles.rowTitle}>{model.name || model.id}</span>
                  <span className={styles.rowMeta}>
                    {t('devecoModelMeta', {
                      context: model.context.toLocaleString(),
                      output: model.output.toLocaleString(),
                    })}
                    {model.reasoning ? ` · ${t('devecoModelReasoning')}` : ''}
                    {model.tool_call ? ` · ${t('devecoModelTools')}` : ''}
                    {model.vision ? ` · ${t('devecoModelVision')}` : ''}
                  </span>
                </span>
              </label>
            ))}
            {models.length === 0 ? <div className={styles.hint}>{t('devecoNoModels')}</div> : null}
          </div>
          {error ? <div className={styles.error}>{error}</div> : null}
        </>
      )}
    </Modal>
  )
}
