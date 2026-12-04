import { useEffect, useRef } from 'react'
import { hapticTap } from '../../services/haptics.js'
import {
  beginMobileSiderDrag,
  endMobileSiderDrag,
  mobileSiderWidth,
  moveMobileSiderDrag,
  useMobileSider,
} from './mobileSiderState.js'

/** 纵向先动这么多像素说明用户在滚动页面，不再进入拖拽 */
const VERTICAL_SLOP = 12

/** 横向先走这么多像素才开始拖动抽屉，避免轻点抖动误开 */
const HORIZONTAL_START = 8

/** 拖动结束后浏览器还可能补发 click，这段时间内拦掉一次，避免误触 */
const CLICK_SUPPRESS_MS = 400

const SCROLLS_X = /auto|scroll/

/** 从触摸落点向上找，落点在横向可滚动区域（代码块、宽表格）里时交给原元素处理 */
const startsInHorizontalScroller = (target: EventTarget | null, boundary: Element) => {
  for (
    let node = target instanceof Element ? target : null;
    node && node !== boundary;
    node = node.parentElement
  ) {
    const style = getComputedStyle(node)
    if (SCROLLS_X.test(style.overflowX) && node.scrollWidth > node.clientWidth) {
      return true
    }
  }
  return false
}

/** 落点分别在输入框里（选区拖动）或显式标记不参与滑动时不处理 */
const startsInEditable = (target: EventTarget | null) =>
  target instanceof Element &&
  target.closest('input, textarea, select, [contenteditable="true"], [data-swipe-ignore]') !== null

/**
 * 移动端主界面右滑：抽屉跟随手指滑出，过半松手吸附展开，否则回弹收起。
 *
 * 返回挂到主内容容器上的 ref；抽屉与遮罩上的手势不受影响。
 */
export const useSwipeToOpenSider = (enabled: boolean) => {
  const ref = useRef<HTMLElement>(null)

  useEffect(() => {
    const element = ref.current
    if (!enabled || !element) {
      return
    }

    let width = mobileSiderWidth()
    let startX = 0
    let startY = 0
    let offset = 0
    let tracking = false
    let horizontal = false
    let crossedHalf = false
    let suppressClickUntil = 0

    const stop = () => {
      tracking = false
      horizontal = false
    }

    const onTouchStart = (event: TouchEvent) => {
      stop()
      const sider = useMobileSider.getState()
      if (event.touches.length !== 1 || sider.open || sider.dragging) {
        return
      }
      const target = event.target
      if (startsInEditable(target) || startsInHorizontalScroller(target, element)) {
        return
      }
      // 旋转屏幕/键盘收放后宽度可能变化，每次手势重新取
      width = mobileSiderWidth()
      const touch = event.touches[0]
      startX = touch.clientX
      startY = touch.clientY
      offset = -width
      crossedHalf = false
      tracking = true
    }

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking) {
        return
      }
      if (event.touches.length !== 1) {
        stop()
        return
      }
      const touch = event.touches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      if (!horizontal) {
        // 先出现明显的纵向位移说明用户在滚动页面，交给列表滚动
        if (Math.abs(dy) > VERTICAL_SLOP && Math.abs(dy) >= Math.abs(dx)) {
          stop()
          return
        }
        if (dx < HORIZONTAL_START) {
          return
        }
        horizontal = true
        offset = Math.min(0, -width + dx)
        beginMobileSiderDrag(offset)
      } else {
        offset = Math.max(-width, Math.min(0, -width + dx))
        moveMobileSiderDrag(offset)
      }
      if (!crossedHalf && offset > -width / 2) {
        crossedHalf = true
        hapticTap()
      }
      // 进入横向拖拽后阻止页面/列表继续做纵向滚动
      if (event.cancelable) {
        event.preventDefault()
      }
    }

    const finish = () => {
      if (tracking && horizontal) {
        endMobileSiderDrag(offset)
        suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS
      }
      stop()
    }

    const onClickCapture = (event: MouseEvent) => {
      if (Date.now() >= suppressClickUntil) {
        return
      }
      suppressClickUntil = 0
      event.preventDefault()
      event.stopPropagation()
    }

    element.addEventListener('touchstart', onTouchStart, { passive: true })
    element.addEventListener('touchmove', onTouchMove, { passive: false })
    element.addEventListener('touchend', finish, { passive: true })
    element.addEventListener('touchcancel', finish, { passive: true })
    element.addEventListener('click', onClickCapture, true)
    return () => {
      element.removeEventListener('touchstart', onTouchStart)
      element.removeEventListener('touchmove', onTouchMove)
      element.removeEventListener('touchend', finish)
      element.removeEventListener('touchcancel', finish)
      element.removeEventListener('click', onClickCapture, true)
    }
  }, [enabled])

  return ref
}
