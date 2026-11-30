import { useCallback, useEffect, useState } from 'react'
import {
  LOCAL_LLM_PROVIDER_ID,
  cancelLocalLlmDownload,
  deleteLocalLlmModel,
  downloadLocalLlmEngine,
  downloadLocalLlmModel,
  getLocalLlmCatalog,
  getLocalLlmState,
  isPocLocalLlmSupported,
  setLocalLlmSource,
  startLocalLlm,
  stopLocalLlm,
  type LocalLlmCatalog,
  type LocalLlmModelState,
  type LocalLlmSource,
  type LocalLlmState,
} from '../../services/pocLocalLlm.js'
import {
  activateProvider,
  createProvider,
  updateProvider,
} from '../../services/flyai/admin.js'
import { useAuth } from '../../services/flyai/auth.js'
import { setThinking, useSettings } from '../../services/settings.js'
import { Toggle } from './admin/AdminCommon.js'
import { Button } from '../base/Button.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import styles from './PocLocalLlmPanel.module.css'

const CONTEXTS = [16384, 32768, 65536, 131072, 262144]
const KV_TYPES = [
  { value: 'q8_0', label: 'q8_0（推荐，省内存）' },
  { value: 'f16', label: 'f16（更精确，更占内存）' },
]
const DEVICES = [
  { value: 'auto', label: '自动' },
  { value: 'npu', label: '骁龙 NPU' },
  { value: 'opencl', label: 'Adreno GPU' },
  { value: 'cpu', label: 'CPU' },
]
const SOURCES: { value: LocalLlmSource; label: string }[] = [
  { value: 'auto', label: '自动（源站失败再镜像）' },
  { value: 'origin', label: '源站（GitHub / ModelScope）' },
  { value: 'mirror', label: '镜像站（ghproxy / hf-mirror）' },
]

const formatBytes = (bytes: number): string => {
  if (!bytes || bytes < 0) {
    return '—'
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
  }
  return `${Math.round(bytes / 1024 / 1024)} MB`
}

const modelText = (model: LocalLlmModelState): string => {
  const parts = [formatBytes(model.size)]
  if (model.minRamGb) {
    parts.push(`建议 ${model.minRamGb} GB RAM`)
  }
  return parts.join(' · ')
}

export const PocLocalLlmPanel = () => {
  const [state, setState] = useState<LocalLlmState | null>(null)
  const [catalog, setCatalog] = useState<LocalLlmCatalog | null>(null)
  const [selectedModel, setSelectedModel] = useState('')
  const [ctx, setCtx] = useState('32768')
  const [kvType, setKvType] = useState('q8_0')
  const [device, setDevice] = useState<'auto' | 'npu' | 'opencl' | 'cpu'>('auto')
  const [threads, setThreads] = useState('4')
  const [source, setSource] = useState<LocalLlmSource>('auto')
  const [adding, setAdding] = useState(false)
  const [pendingDelete, setPendingDelete] = useState('')
  const isAdmin = useAuth((store) => store.user?.role === 'admin')
  const thinking = useSettings((store) => store.thinking)

  const refresh = useCallback(() => {
    setState(getLocalLlmState())
    setCatalog(getLocalLlmCatalog())
  }, [])

  useEffect(() => {
    refresh()
    const timer = window.setInterval(refresh, 1000)
    return () => window.clearInterval(timer)
  }, [refresh])

  useEffect(() => {
    if (!state) {
      return
    }
    if (state.modelId) {
      setSelectedModel(state.modelId)
    } else if (!selectedModel) {
      const first = state.models.find((item) => item.installed) ?? state.models[0]
      if (first) {
        setSelectedModel(first.id)
      }
    }
  }, [state, selectedModel])

  useEffect(() => {
    if (state?.source) {
      setSource(state.source)
    }
  }, [state?.source])

  if (!isPocLocalLlmSupported()) {
    return null
  }

  const run = (result: { ok: boolean; error?: string }) => {
    if (!result.ok) {
      showToast(result.error || '操作失败')
    }
    refresh()
  }

  const changeSource = (value: string) => {
    const next = value as LocalLlmSource
    setSource(next)
    const result = setLocalLlmSource(next)
    if (!result.ok) {
      showToast(result.error || '保存失败')
    }
    refresh()
  }

  const engine = state?.engine
  const models = state?.models ?? []
  const running = state?.running === true
  const engineInstalled = engine?.installed === true
  const selected = models.find((item) => item.id === selectedModel)

  const start = () => {
    if (!selectedModel) {
      showToast('请先选择模型')
      return
    }
    run(
      startLocalLlm({
        modelId: selectedModel,
        ctx: Number(ctx),
        kvType,
        device,
        threads: Number(threads),
      })
    )
  }

  const localProviderPayload = () => ({
    id: LOCAL_LLM_PROVIDER_ID,
    type: 'openai',
    base_url: 'http://127.0.0.1:8080/v1',
    api_key: 'local',
    model: state?.modelId || 'local',
    group: '本地',
    params: { temperature: 0.7, max_tokens: 4096 },
    // Qwen3.5 的聊天模板用 enable_thinking 控制是否输出思考块；
    // 关闭思考由输入框/面板的“深度思考”开关触发 thinking_off_params。
    thinking_params: { chat_template_kwargs: { enable_thinking: true } },
    thinking_off_params: { chat_template_kwargs: { enable_thinking: false } },
    vision: false,
  })

  const addProvider = async () => {
    if (!state?.running || !state.modelId) {
      return
    }
    setAdding(true)
    const payload = localProviderPayload()
    try {
      try {
        await createProvider(payload)
      } catch {
        await updateProvider(LOCAL_LLM_PROVIDER_ID, payload)
      }
      const activated = await activateProvider(LOCAL_LLM_PROVIDER_ID)
      if (!activated.ok) {
        throw new Error('已添加到模型列表，但设为当前模型失败')
      }
      showToast('已添加到模型列表并设为当前模型')
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error))
    } finally {
      setAdding(false)
    }
  }

  const toggleThinking = (next: boolean) => {
    setThinking(next)
    if (isAdmin) {
      // 已存在的本地 provider 顺手补上思考参数；尚未创建时忽略 404
      void updateProvider(LOCAL_LLM_PROVIDER_ID, localProviderPayload()).catch(() => {})
    }
  }

  const downloadButton = (downloading: boolean, progress: number, onDownload: () => void) =>
    downloading ? (
      <div className={styles.downloading}>
        <div className={styles.progress}>
          <div className={styles.bar} style={{ width: `${Math.max(2, progress)}%` }} />
        </div>
        <span className={styles.percent}>{progress}%</span>
        <Button variant="outlined" size="s" onClick={() => run(cancelLocalLlmDownload())}>
          取消
        </Button>
      </div>
    ) : (
      <Button variant="outlined" size="s" onClick={onDownload}>
        下载
      </Button>
    )

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div className={styles.pageTitle}>本地模型</div>
        <div className={styles.subtitle}>
          按需下载引擎与模型，在本机运行；不会打进 APK。
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.notice}>
          引擎与模型按需下载，不会打进 APK。当前设备：{state?.soc || '未知'}
          {state?.qualcomm ? ' · 骁龙' : ''}
          {state?.v73 ? ' · Hexagon v73（自动关闭 HMX）' : ''}
          {state?.freeBytes ? ` · 可用 ${formatBytes(state.freeBytes)}` : ''}
        </div>

        <section className={styles.section}>
          <div className={styles.row}>
            <div className={styles.text}>
              <div className={styles.title}>下载源</div>
              <div className={styles.desc}>
                源站：GitHub / ModelScope；镜像站：ghproxy / hf-mirror。下载已开始时切换在下次生效。
              </div>
            </div>
            <Select
              value={source}
              options={SOURCES}
              onChange={changeSource}
              ariaLabel="下载源"
            />
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.row}>
            <div className={styles.text}>
              <div className={styles.title}>llama.cpp 引擎 {engine?.version ?? ''}</div>
              <div className={styles.desc}>
                {engineInstalled
                  ? '已安装（骁龙 Android 包，含 CPU / OpenCL / Hexagon 后端）'
                  : `未安装 · ${formatBytes(catalog?.engine.size ?? engine?.size ?? 0)}`}
              </div>
            </div>
            {engineInstalled ? (
              <span className={styles.ok}>已就绪</span>
            ) : (
              downloadButton(
                engine?.downloading === true,
                engine?.progress ?? 0,
                () => run(downloadLocalLlmEngine())
              )
            )}
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.sectionTitle}>模型</div>
          {models.map((model) => (
            <div className={styles.modelRow} key={model.id}>
              <div className={styles.row}>
                <div className={styles.text}>
                  <div className={styles.title}>{model.name}</div>
                  <div className={styles.desc}>{modelText(model)}</div>
                </div>
                <div className={styles.actions}>
                  {model.installed ? (
                    <>
                      <span className={styles.ok}>已下载</span>
                      <Button
                        variant="dangerOutlined"
                        size="s"
                        disabled={running && state?.modelId === model.id}
                        onClick={() => {
                          if (pendingDelete === model.id) {
                            setPendingDelete('')
                            run(deleteLocalLlmModel(model.id))
                            return
                          }
                          setPendingDelete(model.id)
                          window.setTimeout(() => {
                            setPendingDelete((current) =>
                              current === model.id ? '' : current
                            )
                          }, 4000)
                        }}
                      >
                        {pendingDelete === model.id ? '确认删除' : '删除'}
                      </Button>
                    </>
                  ) : (
                    downloadButton(
                      model.downloading,
                      model.progress,
                      () => run(downloadLocalLlmModel(model.id))
                    )
                  )}
                </div>
              </div>
              {model.downloading ? (
                <div className={styles.progress}>
                  <div className={styles.bar} style={{ width: `${Math.max(2, model.progress)}%` }} />
                </div>
              ) : null}
            </div>
          ))}
        </section>

        <section className={styles.section}>
          <div className={styles.sectionTitle}>运行配置</div>
          <div className={styles.options}>
            <label className={styles.field}>
              <span>模型</span>
              <Select
                value={selectedModel}
                options={models.map((model) => ({
                  value: model.id,
                  label: `${model.name}${model.installed ? '' : '（未下载）'}`,
                }))}
                onChange={setSelectedModel}
                ariaLabel="本地模型"
                disabled={running}
              />
            </label>
            <label className={styles.field}>
              <span>上下文</span>
              <Select
                value={ctx}
                options={CONTEXTS.map((value) => ({
                  value: String(value),
                  label: `${value / 1024}K`,
                }))}
                onChange={setCtx}
                ariaLabel="上下文长度"
                disabled={running}
              />
            </label>
            <label className={styles.field}>
              <span>KV 缓存</span>
              <Select
                value={kvType}
                options={KV_TYPES}
                onChange={setKvType}
                ariaLabel="KV 缓存类型"
                disabled={running}
              />
            </label>
            <label className={styles.field}>
              <span>运行设备</span>
              <Select
                value={device}
                options={DEVICES}
                onChange={(value) => setDevice(value as typeof device)}
                ariaLabel="运行设备"
                disabled={running}
              />
            </label>
            <label className={styles.field}>
              <span>线程数</span>
              <Select
                value={threads}
                options={['2', '4', '6', '8'].map((value) => ({ value, label: value }))}
                onChange={setThreads}
                ariaLabel="线程数"
                disabled={running}
              />
            </label>
          </div>

          <div className={styles.actions}>
            {running ? (
              <>
                <span className={styles.running}>
                  运行中 · {state?.device} · {Math.round((state?.ctx ?? 0) / 1024)}K ·{' '}
                  {state?.kvType}
                </span>
                <Button variant="outlined" size="m" onClick={() => run(stopLocalLlm())}>
                  停止
                </Button>
                {isAdmin ? (
                  <Button size="m" disabled={adding} onClick={() => void addProvider()}>
                    {adding ? '添加中…' : '添加到模型列表'}
                  </Button>
                ) : null}
              </>
            ) : (
              <Button
                size="m"
                disabled={!engineInstalled || !selected?.installed || state?.busy === true}
                onClick={start}
              >
                启动本地模型
              </Button>
            )}
          </div>
          {running ? (
            <div className={styles.desc}>
              OpenAI 接口：{state?.endpoint}（只要 FlyAI 服务在本机，就能直接使用）
            </div>
          ) : null}
        </section>

        <section className={styles.section}>
          <div className={styles.row}>
            <div className={styles.text}>
              <div className={styles.title}>深度思考</div>
              <div className={styles.desc}>
                关闭后请求会带 enable_thinking=false，下一次请求生效。
                已经添加过本地模型时，切换开关会自动更新 provider；否则请先点“添加到模型列表”。
              </div>
            </div>
            <Toggle checked={thinking} label="深度思考" onChange={toggleThinking} />
          </div>
        </section>

        {state?.error ? <div className={styles.error}>{state.error}</div> : null}
        {state?.logTail ? (
          <details className={styles.details}>
            <summary>服务日志</summary>
            <pre className={styles.log}>{state.logTail}</pre>
          </details>
        ) : null}
      </div>
    </div>
  )
}
