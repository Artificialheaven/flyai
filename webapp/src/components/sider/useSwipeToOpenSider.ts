import { useEffect, useRef } from 'react'
import { isOpenSiderSwipe } from './swipeGesture.js'
import { openMobileSider, useMobileSider } from './mobileSiderState.js'

/** 纵向先动这么多像素说明用户在滚动页面，不再等右滑判定 */
const VERTICAL_SLOP = 12

/** 滑动结束后浏览器还可能补发 click，这段时间内拦掉一次，避免误触 */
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
 * 移动端主界面右滑打开侧边栏抽屉。
 *
 * 返回挂到主内容容器上的 ref；只监听该容器，抽屉与遮罩上的手势不受影响。
 */
export const useSwipeToOpenSider = (enabled: boolean) => {
  const ref = useRef<HTMLElement>(null)

  useEffect(() => {
    const element = ref.current
    if (!enabled || !element) {
      return
    }

    let startX = 0
    let startY = 0
    let startedAt = 0
    let tracking = false
    let suppressClickUntil = 0

    const stop = () => {
      tracking = false
    }

    const onTouchStart = (event: TouchEvent) => {
      stop()
      if (event.touches.length !== 1 || useMobileSider.getState().open) {
        return
      }
      const target = event.target
      if (startsInEditable(target) || startsInHorizontalScroller(target, element)) {
        return
      }
      const touch = event.touches[0]
      startX = touch.clientX
      startY = touch.clientY
      startedAt = Date.now()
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
      if (Math.abs(dy) > VERTICAL_SLOP && Math.abs(dy) >= Math.abs(dx)) {
        stop()
        return
      }
      if (!isOpenSiderSwipe(startX, startY, touch.clientX, touch.clientY, Date.now() - startedAt)) {
        return
      }
      stop()
      suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS
      openMobileSider()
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
    element.addEventListener('touchmove', onTouchMove, { passive: true })
    element.addEventListener('touchend', stop, { passive: true })
    element.addEventListener('touchcancel', stop, { passive: true })
    element.addEventListener('click', onClickCapture, true)
    return () => {
      element.removeEventListener('touchstart', onTouchStart)
      element.removeEventListener('touchmove', onTouchMove)
      element.removeEventListener('touchend', stop)
      element.removeEventListener('touchcancel', stop)
      element.removeEventListener('click', onClickCapture, true)
    }
  }, [enabled])

  return ref
}
