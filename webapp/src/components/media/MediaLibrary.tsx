import { useEffect, useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { assetUrl } from '../../services/flyai/client.js'
import { listMedia, type MediaItem } from '../../services/flyai/media.js'
import { listLocalUploads, type LocalUpload } from '../../services/chat/db.js'
import { addDraftFiles } from '../../services/chat/drafts.js'
import { selectSession, useChatStore } from '../../services/chat/store.js'
import { downloadBlob, downloadUrl } from '../../services/native.js'
import { showToast } from '../base/toastState.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import {
  IconDownloadOutline16,
  IconPlusOutline16,
} from '../base/icons.js'
import { ImageViewer, suggestImageName, type ViewerImage } from '../images/ImageViewer.js'
import { closeMediaLibrary, useMediaLibrary } from './mediaLibraryState.js'
import styles from './MediaLibrary.module.css'

type Tab = 'images' | 'audio' | 'files'

const formatSize = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const audioName = (url: string): string => {
  try {
    const base = new URL(url, window.location.href).pathname.split('/').pop() ?? ''
    if (/\.(mp3|wav|m4a|ogg|opus|aac|flac)$/i.test(base)) {
      return base
    }
  } catch {
    // 非法 URL 用兜底名
  }
  return 'audio.mp3'
}

/** 媒体库：集中浏览生成图、语音与本机上传原件，可下载或再次放入输入框 */
export const MediaLibrary = () => {
  const t = useTranslate()
  const open = useMediaLibrary((state) => state.open)
  const activeId = useChatStore((state) => state.activeId)
  const [tab, setTab] = useState<Tab>('images')
  const [media, setMedia] = useState<MediaItem[]>([])
  const [uploads, setUploads] = useState<LocalUpload[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [viewer, setViewer] = useState<ViewerImage | null>(null)
  const [busyId, setBusyId] = useState('')

  useEffect(() => {
    if (!open) {
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    void Promise.all([listMedia({ limit: 300 }), listLocalUploads()])
      .then(([remote, local]) => {
        if (!cancelled) {
          setMedia(remote.items)
          setUploads(local)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(errorText(err))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [open])

  // 上传原件的本地预览地址随列表重建，关闭时统一释放
  const [uploadUrls, setUploadUrls] = useState<Record<string, string>>({})
  useEffect(() => {
    const map: Record<string, string> = {}
    uploads.forEach((upload) => {
      map[upload.id] = URL.createObjectURL(upload.blob)
    })
    setUploadUrls(map)
    return () => {
      Object.values(map).forEach((url) => URL.revokeObjectURL(url))
    }
  }, [uploads])

  const ImageTab = useMemo(() => {
    const localImages = uploads.filter((upload) => upload.isImage)
    const files = uploads.filter((upload) => !upload.isImage)
    return { localImages, files }
  }, [uploads])

  const sendFile = async (file: File, id: string) => {
    if (!activeId) {
      showToast(t('mediaNoSession'))
      return
    }
    setBusyId(id)
    try {
      const failure = await addDraftFiles(activeId, [file])
      if (failure) {
        showToast({ key: failure.key, params: failure.params, type: 'error' })
      } else {
        showToast(t('mediaSentToChat'))
      }
    } catch (err) {
      showToast({ key: 'mediaSendFailed', params: { message: errorText(err) }, type: 'error' })
    } finally {
      setBusyId('')
    }
  }

  const reuseRemote = async (item: MediaItem) => {
    setBusyId(item.id)
    try {
      const response = await fetch(assetUrl(item.url))
      if (!response.ok) {
        throw new Error(String(response.status))
      }
      const blob = await response.blob()
      const name = suggestImageName(item.url)
      await sendFile(new File([blob], name, { type: blob.type || 'image/jpeg' }), item.id)
    } catch (err) {
      showToast({ key: 'mediaSendFailed', params: { message: errorText(err) }, type: 'error' })
    } finally {
      setBusyId('')
    }
  }

  const reuseLocal = async (upload: LocalUpload) => {
    await sendFile(
      new File([upload.blob], upload.name, { type: upload.mimeType || upload.blob.type }),
      upload.id
    )
  }

  const saveRemote = async (url: string, name: string) => {
    if (!(await downloadUrl(assetUrl(url), name))) {
      showToast({ key: 'mediaDownloadFailed', type: 'error' })
    }
  }

  const saveLocal = async (upload: LocalUpload) => {
    if (!(await downloadBlob(upload.blob, upload.name, upload.mimeType))) {
      showToast({ key: 'mediaDownloadFailed', type: 'error' })
    }
  }

  const openSession = (sessionId: string) => {
    closeMediaLibrary()
    selectSession(sessionId)
  }

  if (!open) {
    return null
  }

  const images = media.filter((item) => item.kind === 'image')
  const audios = media.filter((item) => item.kind === 'audio')
  const tabs: { key: Tab; label: string; count: number }[] = [
    { key: 'images', label: t('mediaTabImages'), count: images.length + ImageTab.localImages.length },
    { key: 'audio', label: t('mediaTabAudio'), count: audios.length },
    { key: 'files', label: t('mediaTabFiles'), count: ImageTab.files.length },
  ]

  return (
    <Modal
      title={t('mediaLibraryTitle')}
      onClose={closeMediaLibrary}
      footer={<Button onClick={closeMediaLibrary}>{t('close')}</Button>}
    >
      <div className={styles.tabs}>
        {tabs.map((item) => (
          <button
            key={item.key}
            type="button"
            className={tab === item.key ? `${styles.tab} ${styles.tabActive}` : styles.tab}
            onClick={() => setTab(item.key)}
          >
            {item.label}
            {item.count > 0 ? <span className={styles.count}>{item.count}</span> : null}
          </button>
        ))}
      </div>

      {loading ? <div className={styles.status}>{t('mediaLoading')}</div> : null}
      {!loading && error ? (
        <div className={styles.status}>{t('mediaLoadFailed', { message: error })}</div>
      ) : null}

      {!loading && !error && tab === 'images' ? (
        images.length + ImageTab.localImages.length === 0 ? (
          <div className={styles.status}>{t('mediaEmptyImages')}</div>
        ) : (
          <div className={styles.grid}>
            {images.map((item) => {
              const src = assetUrl(item.url)
              return (
                <div key={item.id} className={styles.card}>
                  <button
                    type="button"
                    className={styles.thumb}
                    onClick={() =>
                      setViewer({
                        src,
                        meta: item.meta as ViewerImage['meta'],
                        name: suggestImageName(item.url),
                      })
                    }
                  >
                    <img loading="lazy" src={src} alt="" />
                  </button>
                  <div className={styles.cardActions}>
                    <button
                      type="button"
                      className={styles.cardButton}
                      title={t('mediaUseAsReference')}
                      aria-label={t('mediaUseAsReference')}
                      disabled={busyId === item.id}
                      onClick={() => void reuseRemote(item)}
                    >
                      <IconPlusOutline16 />
                    </button>
                    <button
                      type="button"
                      className={styles.cardButton}
                      title={t('mediaDownload')}
                      aria-label={t('mediaDownload')}
                      onClick={() => void saveRemote(item.url, suggestImageName(item.url))}
                    >
                      <IconDownloadOutline16 />
                    </button>
                  </div>
                  <button
                    type="button"
                    className={styles.cardMeta}
                    onClick={() => openSession(item.session_id)}
                  >
                    {item.session_title}
                  </button>
                </div>
              )
            })}
            {ImageTab.localImages.map((upload) => (
              <div key={upload.id} className={styles.card}>
                <button
                  type="button"
                  className={styles.thumb}
                  onClick={() =>
                    setViewer({
                      src: uploadUrls[upload.id] ?? '',
                      name: upload.name,
                    })
                  }
                >
                  <img loading="lazy" src={uploadUrls[upload.id]} alt={upload.name} />
                </button>
                <div className={styles.cardActions}>
                  <button
                    type="button"
                    className={styles.cardButton}
                    title={t('mediaUseAsReference')}
                    aria-label={t('mediaUseAsReference')}
                    disabled={busyId === upload.id}
                    onClick={() => void reuseLocal(upload)}
                  >
                    <IconPlusOutline16 />
                  </button>
                  <button
                    type="button"
                    className={styles.cardButton}
                    title={t('mediaDownload')}
                    aria-label={t('mediaDownload')}
                    onClick={() => void saveLocal(upload)}
                  >
                    <IconDownloadOutline16 />
                  </button>
                </div>
                <button
                  type="button"
                  className={styles.cardMeta}
                  onClick={() => openSession(upload.sessionId)}
                >
                  {upload.sessionTitle}
                </button>
              </div>
            ))}
          </div>
        )
      ) : null}

      {!loading && !error && tab === 'audio' ? (
        audios.length === 0 ? (
          <div className={styles.status}>{t('mediaEmptyAudio')}</div>
        ) : (
          <div className={styles.list}>
            {audios.map((item) => (
              <div key={item.id} className={styles.row}>
                <div className={styles.rowInfo}>
                  <button
                    type="button"
                    className={styles.rowTitle}
                    onClick={() => openSession(item.session_id)}
                  >
                    {item.session_title}
                  </button>
                  <audio
                    controls
                    preload="none"
                    src={assetUrl(item.url)}
                    className={styles.audio}
                  />
                </div>
                <button
                  type="button"
                  className={styles.cardButton}
                  title={t('mediaDownload')}
                  aria-label={t('mediaDownload')}
                  onClick={() => void saveRemote(item.url, audioName(item.url))}
                >
                  <IconDownloadOutline16 />
                </button>
              </div>
            ))}
          </div>
        )
      ) : null}

      {!loading && !error && tab === 'files' ? (
        ImageTab.files.length === 0 ? (
          <div className={styles.status}>{t('mediaEmptyFiles')}</div>
        ) : (
          <div className={styles.list}>
            {ImageTab.files.map((upload) => (
              <div key={upload.id} className={styles.row}>
                <div className={styles.rowInfo}>
                  <button
                    type="button"
                    className={styles.rowTitle}
                    onClick={() => openSession(upload.sessionId)}
                  >
                    {upload.name}
                  </button>
                  <span className={styles.rowSub}>
                    {formatSize(upload.size)} · {upload.sessionTitle}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.cardButton}
                  title={t('mediaDownload')}
                  aria-label={t('mediaDownload')}
                  onClick={() => void saveLocal(upload)}
                >
                  <IconDownloadOutline16 />
                </button>
              </div>
            ))}
          </div>
        )
      ) : null}

      {viewer ? <ImageViewer image={viewer} onClose={() => setViewer(null)} /> : null}
    </Modal>
  )
}
