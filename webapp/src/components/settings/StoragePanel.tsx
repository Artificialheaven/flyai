import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  clearNativeStorage,
  deleteStorage,
  isPocStorageSupported,
  scanNativeStorage,
  scanStorage,
  type StorageCategory,
} from '../../services/storage.js'
import { formatSize } from '../../services/attachments.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import styles from './StoragePanel.module.css'

const CATEGORY_META: Record<
  string,
  { label: TranslationKey; description: TranslationKey }
> = {
  uploads: {
    label: 'storageUploadsLabel',
    description: 'storageUploadsDesc',
  },
  user_backups: {
    label: 'storageUserBackupsLabel',
    description: 'storageUserBackupsDesc',
  },
  top_backups: {
    label: 'storageTopBackupsLabel',
    description: 'storageTopBackupsDesc',
  },
  extensions_tmp: {
    label: 'storageExtensionsTmpLabel',
    description: 'storageExtensionsTmpDesc',
  },
  pycache: {
    label: 'storagePycacheLabel',
    description: 'storagePycacheDesc',
  },
  embedding_cache: {
    label: 'storageEmbeddingCacheLabel',
    description: 'storageEmbeddingCacheDesc',
  },
  webview_cache: {
    label: 'storageWebviewCacheLabel',
    description: 'storageWebviewCacheDesc',
  },
  update_downloads: {
    label: 'storageUpdateDownloadsLabel',
    description: 'storageUpdateDownloadsDesc',
  },
  runtime_logs: {
    label: 'storageRuntimeLogsLabel',
    description: 'storageRuntimeLogsDesc',
  },
  local_llm: {
    label: 'storageLocalLlmLabel',
    description: 'storageLocalLlmDesc',
  },
}

const GROUP_ORDER: ('cache' | 'data')[] = ['cache', 'data']

const categoryLabel = (id: string): TranslationKey =>
  CATEGORY_META[id]?.label ?? 'storageUnknownCategory'

const categoryDescription = (id: string): TranslationKey =>
  CATEGORY_META[id]?.description ?? 'storageUnknownCategoryDesc'

export const StoragePanel = () => {
  const t = useTranslate()
  const [categories, setCategories] = useState<StorageCategory[]>([])
  const [freeBytes, setFreeBytes] = useState<number | null>(null)
  const [totalBytes, setTotalBytes] = useState<number | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    let serverCategories: StorageCategory[] = []
    let message = ''
    try {
      const result = await scanStorage()
      serverCategories = result.categories
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    const native = isPocStorageSupported() ? scanNativeStorage() : null
    const merged = [...serverCategories]
    for (const item of native?.categories ?? []) {
      const index = merged.findIndex((existing) => existing.id === item.id)
      if (index >= 0) {
        merged[index] = item
      } else {
        merged.push(item)
      }
    }
    merged.sort((a, b) => b.size - a.size)
    setCategories(merged)
    setFreeBytes(native?.freeBytes ?? null)
    setTotalBytes(native?.totalBytes ?? null)
    setSelected((previous) => {
      const valid = new Set(merged.map((item) => item.id))
      return new Set([...previous].filter((id) => valid.has(id)))
    })
    if (message && merged.length === 0) {
      setError(message)
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const groups = useMemo(
    () =>
      GROUP_ORDER.map((group) => ({
        group,
        items: categories.filter((item) => item.group === group),
      })).filter((entry) => entry.items.length > 0),
    [categories]
  )

  const selectedItems = useMemo(
    () => categories.filter((item) => selected.has(item.id)),
    [categories, selected]
  )
  const selectedSize = selectedItems.reduce((sum, item) => sum + item.size, 0)

  const toggle = (id: string) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const clearSelected = async () => {
    if (busy || selectedItems.length === 0) {
      return
    }
    setBusy(true)
    let freed = 0
    let failed = false
    const serverIds = selectedItems.filter((item) => !item.native).map((item) => item.id)
    const nativeItems = selectedItems.filter((item) => item.native)
    if (serverIds.length > 0) {
      try {
        const result = await deleteStorage(serverIds)
        freed += result.freed
        if (result.results.some((item) => !item.ok)) {
          failed = true
        }
      } catch {
        failed = true
      }
    }
    for (const item of nativeItems) {
      const result = clearNativeStorage(item.id)
      if (result.ok) {
        freed += item.size
      } else {
        failed = true
      }
    }
    await refresh()
    setSelected(new Set())
    setConfirming(false)
    setBusy(false)
    if (failed) {
      showToast({ key: 'storageClearPartial', type: 'error' })
    } else {
      showToast({ key: 'storageCleared', params: { size: formatSize(freed) } })
    }
  }

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div className={styles.headrow}>
          <div>
            <div className={styles.pageTitle}>{t('storageTitle')}</div>
            <div className={styles.subtitle}>{t('storageSubtitle')}</div>
          </div>
          <Button
            variant="outlined"
            size="m"
            disabled={loading || busy}
            onClick={() => void refresh()}
          >
            {t(loading ? 'storageScanning' : 'storageRefresh')}
          </Button>
        </div>
        {freeBytes !== null ? (
          <div className={styles.notice}>
            {t('storageFreeSpace', { size: formatSize(freeBytes) })}
            {totalBytes ? ` / ${formatSize(totalBytes)}` : ''}
          </div>
        ) : null}
        {error ? <div className={styles.error}>{error}</div> : null}
      </div>

      {loading ? (
        <div className={styles.empty}>{t('storageScanning')}</div>
      ) : categories.length === 0 ? (
        <div className={styles.empty}>{t('storageEmpty')}</div>
      ) : (
        groups.map(({ group, items }) => (
          <section key={group} className={styles.section}>
            <div className={styles.sectionTitle}>
              <span>{t(group === 'cache' ? 'storageGroupCache' : 'storageGroupData')}</span>
              <span className={styles.sectionSize}>
                {formatSize(items.reduce((sum, item) => sum + item.size, 0))}
              </span>
            </div>
            {items.map((item) => (
              <label key={item.id} className={styles.row}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={selected.has(item.id)}
                  onChange={() => toggle(item.id)}
                />
                <span className={styles.text}>
                  <span className={styles.title}>
                    {t(categoryLabel(item.id))}
                    {item.warning ? (
                      <span className={styles.warning}>{t('storageWarningBadge')}</span>
                    ) : null}
                  </span>
                  <span className={styles.desc}>{t(categoryDescription(item.id))}</span>
                  <span className={styles.meta}>
                    {t('storageFileCount', { count: item.files })} · {item.path}
                  </span>
                </span>
                <span className={styles.size}>{formatSize(item.size)}</span>
              </label>
            ))}
          </section>
        ))
      )}

      <div className={styles.footer}>
        <div className={styles.selection}>
          {t('storageSelected', {
            count: selectedItems.length,
            size: formatSize(selectedSize),
          })}
        </div>
        <Button
          variant="danger"
          size="m"
          disabled={busy || selectedItems.length === 0}
          onClick={() => setConfirming(true)}
        >
          {t(busy ? 'storageClearing' : 'storageClearSelected')}
        </Button>
      </div>

      {confirming ? (
        <Modal
          title={t('storageClearConfirmTitle')}
          onClose={() => {
            if (!busy) {
              setConfirming(false)
            }
          }}
          footer={
            <div className={styles.confirmActions}>
              <Button
                variant="outlined"
                autoFocus
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                {t('cancel')}
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => void clearSelected()}>
                {t(busy ? 'storageClearing' : 'storageClearSelected')}
              </Button>
            </div>
          }
        >
          <div className={styles.confirmBody}>
            <p>{t('storageClearConfirmDesc', { size: formatSize(selectedSize) })}</p>
            <ul className={styles.confirmList}>
              {selectedItems.map((item) => (
                <li key={item.id}>
                  <span>{t(categoryLabel(item.id))}</span>
                  <span>{formatSize(item.size)}</span>
                </li>
              ))}
            </ul>
            {selected.has('uploads') ? (
              <p className={styles.confirmWarning}>{t('storageUploadsWarning')}</p>
            ) : null}
            {selected.has('local_llm') ? (
              <p className={styles.confirmWarning}>{t('storageLocalLlmWarning')}</p>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
