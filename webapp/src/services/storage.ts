/**
 * 存储清理：服务端扫描 + POC 原生缓存桥。
 *
 * 服务端类别由后端白名单构造，前端只提交类别 id；POC 额外提供 WebView
 * 缓存、更新下载包、运行日志与本地模型目录，两者在面板里合并展示。
 */

import { request } from './flyai/client.js'

export type StorageCategory = {
  id: string
  group: 'cache' | 'data'
  size: number
  files: number
  path: string
  admin_only?: boolean
  warning?: boolean
  /** 由原生桥提供，删除时走 FlyAIPoc.storageClear */
  native?: boolean
}

export type StorageScan = {
  categories: StorageCategory[]
  total: number
  freeBytes?: number
  totalBytes?: number
}

export type StorageDeleteResult = {
  id: string
  ok: boolean
  freed: number
  files: number
  error?: string
}

export type StorageDeleteResponse = {
  results: StorageDeleteResult[]
  freed: number
}

export type StorageNativeResult = { ok: boolean; error?: string }

type Bridge = {
  storageScan?: (token: string) => string
  storageClear?: (token: string, id: string) => string
}

type PocWindow = Window & {
  __flyaiPoc?: { token?: string }
  FlyAIPoc?: Bridge
}

const pocWindow = (): PocWindow | null =>
  typeof window === 'undefined' ? null : (window as PocWindow)

const token = (): string => pocWindow()?.__flyaiPoc?.token ?? ''

const bridge = (): Bridge | undefined => pocWindow()?.FlyAIPoc

export const isPocStorageSupported = (): boolean =>
  Boolean(bridge()?.storageScan && token())

export const scanStorage = (): Promise<StorageScan> =>
  request<StorageScan>('/api/storage/scan')

export const deleteStorage = (ids: string[]): Promise<StorageDeleteResponse> =>
  request<StorageDeleteResponse>('/api/storage/delete', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  })

export const scanNativeStorage = (): StorageScan | null => {
  const fn = bridge()?.storageScan
  const current = token()
  if (!fn || !current) {
    return null
  }
  try {
    // WebView 的 Java 桥依赖 this，必须带接收者调用
    const raw = fn.call(bridge(), current)
    if (!raw) {
      return null
    }
    const parsed = JSON.parse(raw) as {
      ok?: boolean
      categories?: Omit<StorageCategory, 'native'>[]
      freeBytes?: number
      totalBytes?: number
    }
    if (!parsed.ok || !Array.isArray(parsed.categories)) {
      return null
    }
    const categories = parsed.categories.map((item) => ({
      ...item,
      native: true,
    }))
    return {
      categories,
      total: categories.reduce((sum, item) => sum + item.size, 0),
      freeBytes: parsed.freeBytes,
      totalBytes: parsed.totalBytes,
    }
  } catch {
    return null
  }
}

export const clearNativeStorage = (id: string): StorageNativeResult => {
  const api = bridge()
  const fn = api?.storageClear
  const current = token()
  if (!fn || !current) {
    return { ok: false, error: 'unsupported' }
  }
  try {
    const raw = fn.call(api, current, id)
    if (!raw) {
      return { ok: false, error: 'empty' }
    }
    const parsed = JSON.parse(raw) as StorageNativeResult
    return { ok: parsed.ok === true, error: parsed.error }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
