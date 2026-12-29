import { create } from 'zustand'
import { isDndMode } from '../../services/settings.js'

type ConfirmRequest = {
  message: string
  resolve: (ok: boolean) => void
}

type ConfirmState = {
  current: ConfirmRequest | null
  queue: ConfirmRequest[]
}

export const useConfirmDialog = create<ConfirmState>(() => ({
  current: null,
  queue: [],
}))

/** 弹出应用内确认框，替代阻塞主线程且受 lint 禁止的 window.confirm。 */
export const askConfirm = (message: string): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    // 勿扰模式：全局确认弹窗直接同意，不再打断操作
    if (isDndMode()) {
      resolve(true)
      return
    }
    const entry: ConfirmRequest = { message, resolve }
    useConfirmDialog.setState((state) =>
      state.current
        ? { queue: [...state.queue, entry] }
        : { current: entry }
    )
  })

export const settleConfirm = (ok: boolean): void => {
  const { current, queue } = useConfirmDialog.getState()
  if (!current) {
    return
  }
  const [next, ...rest] = queue
  useConfirmDialog.setState({ current: next ?? null, queue: rest })
  current.resolve(ok)
}
