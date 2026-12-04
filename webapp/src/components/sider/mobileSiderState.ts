import { create } from 'zustand'
import { hapticTap } from '../../services/haptics.js'

/** 抽屉宽度与 Sider.module.css 的 .mobile 保持一致（300px，窄屏至少留 48px） */
export const mobileSiderWidth = (): number =>
  typeof window === 'undefined' ? 300 : Math.min(300, Math.max(0, window.innerWidth - 48))

type MobileSiderState = {
  /** 目标开合状态；拖动过程中也保持 true，避免抽屉被卸载 */
  open: boolean
  /** 手指是否正在拖动抽屉 */
  dragging: boolean
  /** 拖动时的水平位移（px，0=完全展开，-width=完全收起） */
  offset: number
}

/** 移动端侧边栏抽屉：顶栏菜单/右滑手势打开，点遮罩、左滑抽屉或切换会话后关闭 */
export const useMobileSider = create<MobileSiderState>(() => ({
  open: false,
  dragging: false,
  offset: 0,
}))

export const openMobileSider = () => {
  if (useMobileSider.getState().open) {
    return
  }
  hapticTap()
  useMobileSider.setState({ open: true, dragging: false, offset: 0 })
}

export const closeMobileSider = () =>
  useMobileSider.setState({ open: false, dragging: false, offset: 0 })

/** 主界面右滑开始：抽屉从收起位置跟随手指 */
export const beginMobileSiderDrag = (offset: number) =>
  useMobileSider.setState({ open: true, dragging: true, offset })

export const moveMobileSiderDrag = (offset: number) =>
  useMobileSider.setState({ open: true, dragging: true, offset })

/** 手势松手后遮罩短暂不可点：浏览器补发的 click 可能落在刚出现的遮罩上 */
let maskGuardUntil = 0

export const siderMaskClickable = () => Date.now() >= maskGuardUntil

/** 松手：过半吸附展开，否则收回；拖动方向反过来即抽屉左滑关闭 */
export const endMobileSiderDrag = (offset: number) => {
  const open = offset > -mobileSiderWidth() / 2
  useMobileSider.setState({ open, dragging: false, offset: 0 })
  if (open) {
    maskGuardUntil = Date.now() + 400
    hapticTap()
  }
}
