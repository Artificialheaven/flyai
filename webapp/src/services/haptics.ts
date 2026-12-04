/**
 * 轻量触觉反馈：优先走 POC 原生桥，其次 Capacitor Haptics，
 * 最后退回 Vibration API。所有环境都静默失败，不影响交互。
 */

type HapticsBridge = {
  vibrate?: (token: string, ms: string) => string
}

const pocBridge = (): { token: string; bridge: HapticsBridge } | null => {
  if (typeof window === 'undefined') {
    return null
  }
  const win = window as unknown as {
    __flyaiPoc?: { token?: string }
    FlyAIPoc?: HapticsBridge
  }
  const token = win.__flyaiPoc?.token
  if (!token || !win.FlyAIPoc) {
    return null
  }
  return { token, bridge: win.FlyAIPoc }
}

type CapacitorHaptics = {
  impact?: (options: { style?: string }) => unknown
  vibrate?: (options: { duration?: number }) => unknown
}

const capacitorHaptics = (): CapacitorHaptics | undefined => {
  if (typeof window === 'undefined') {
    return undefined
  }
  const plugins = (
    window as unknown as {
      Capacitor?: { Plugins?: Record<string, CapacitorHaptics | undefined> }
    }
  ).Capacitor?.Plugins
  return plugins?.Haptics
}

const vibrate = (ms: number, style: string) => {
  const poc = pocBridge()
  if (poc?.bridge.vibrate) {
    try {
      poc.bridge.vibrate(poc.token, String(ms))
      return
    } catch {
      // 原生桥异常时继续尝试其他通道
    }
  }
  const haptics = capacitorHaptics()
  if (haptics?.impact) {
    try {
      void Promise.resolve(haptics.impact({ style })).catch(() => {})
      return
    } catch {
      // 插件调用失败时退回 Vibration API
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(ms)
    } catch {
      // 浏览器拒绝震动时忽略
    }
  }
}

/** 轻点：滑动越过阈值、打开抽屉等即时反馈 */
export const hapticTap = () => vibrate(10, 'LIGHT')

/** 明确操作：删除确认、发送失败等稍重的反馈 */
export const hapticImpact = () => vibrate(20, 'MEDIUM')
