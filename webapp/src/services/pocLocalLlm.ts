/**
 * POC 本地模型原生桥：只在 all-in-one APK 的主页面生效。
 *
 * MainActivity 注入 window.__flyaiPoc / window.FlyAIPoc；下载、解压和
 * llama-server 生命周期都在 Android 的 LocalLlmService 里，网页只做展示与配置。
 */

export type LocalLlmEngineState = {
  version: string
  size: number
  installed: boolean
  downloading: boolean
  progress: number
}

export type LocalLlmModelInfo = {
  id: string
  name: string
  size: number
  minRamGb: number
}

export type LocalLlmModelState = LocalLlmModelInfo & {
  installed: boolean
  downloading: boolean
  progress: number
}

export type LocalLlmSource = 'auto' | 'origin' | 'mirror'

export type LocalLlmState = {
  engine: LocalLlmEngineState
  models: LocalLlmModelState[]
  running: boolean
  modelId: string
  device: string
  ctx: number
  kvType: string
  endpoint: string
  soc: string
  qualcomm: boolean
  v73: boolean
  source?: LocalLlmSource
  busy: boolean
  error: string
  freeBytes: number
  logTail?: string
}

export type LocalLlmCatalog = {
  engine: { version: string; size: number }
  models: LocalLlmModelInfo[]
  soc: string
  qualcomm: boolean
  v73: boolean
  port: number
}

export type LocalLlmStartConfig = {
  modelId: string
  ctx: number
  kvType: string
  device: 'auto' | 'npu' | 'opencl' | 'cpu'
  threads: number
}

export type LocalLlmResult = { ok: boolean; error?: string }

type Bridge = {
  localLlmState?: (token: string) => string
  localLlmCatalog?: (token: string) => string
  localLlmSetSource?: (token: string, source: string) => string
  localLlmDownloadEngine?: (token: string) => string
  localLlmDownloadModel?: (token: string, modelId: string) => string
  localLlmStart?: (token: string, config: string) => string
  localLlmStop?: (token: string) => string
  localLlmCancel?: (token: string) => string
  localLlmDeleteModel?: (token: string, modelId: string) => string
}

type PocWindow = Window & {
  __flyaiPoc?: { token?: string }
  FlyAIPoc?: Bridge
}

const pocWindow = (): PocWindow | null =>
  typeof window === 'undefined' ? null : (window as PocWindow)

const token = (): string => pocWindow()?.__flyaiPoc?.token ?? ''

const bridge = (): Bridge | undefined => pocWindow()?.FlyAIPoc

export const isPocLocalLlmSupported = (): boolean =>
  Boolean(bridge()?.localLlmState && token())

export const getLocalLlmState = (): LocalLlmState | null => {
  const fn = bridge()?.localLlmState
  const current = token()
  if (!fn || !current) {
    return null
  }
  try {
    // WebView 的 Java 桥依赖 this，必须带接收者调用
    const raw = fn.call(bridge(), current)
    return raw ? (JSON.parse(raw) as LocalLlmState) : null
  } catch {
    return null
  }
}

export const getLocalLlmCatalog = (): LocalLlmCatalog | null => {
  const fn = bridge()?.localLlmCatalog
  const current = token()
  if (!fn || !current) {
    return null
  }
  try {
    const raw = fn.call(bridge(), current)
    return raw ? (JSON.parse(raw) as LocalLlmCatalog) : null
  } catch {
    return null
  }
}

const call = (name: keyof Bridge, ...args: string[]): LocalLlmResult => {
  const api = bridge()
  const fn = api?.[name] as ((...values: string[]) => string) | undefined
  const current = token()
  if (!fn || !current) {
    return { ok: false, error: 'unsupported' }
  }
  try {
    const raw = fn.call(api, current, ...args)
    if (!raw) {
      return { ok: false, error: 'empty' }
    }
    const parsed = JSON.parse(raw) as LocalLlmResult
    return { ok: parsed.ok === true, error: parsed.error }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export const setLocalLlmSource = (source: LocalLlmSource): LocalLlmResult =>
  call('localLlmSetSource', source)

export const downloadLocalLlmEngine = (): LocalLlmResult => call('localLlmDownloadEngine')
export const downloadLocalLlmModel = (modelId: string): LocalLlmResult =>
  call('localLlmDownloadModel', modelId)
export const startLocalLlm = (config: LocalLlmStartConfig): LocalLlmResult =>
  call('localLlmStart', JSON.stringify(config))
export const stopLocalLlm = (): LocalLlmResult => call('localLlmStop')
export const cancelLocalLlmDownload = (): LocalLlmResult => call('localLlmCancel')
export const deleteLocalLlmModel = (modelId: string): LocalLlmResult =>
  call('localLlmDeleteModel', modelId)

export const LOCAL_LLM_PROVIDER_ID = 'local-llama'
