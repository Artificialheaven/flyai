import { create } from 'zustand'

/** 媒体库弹窗：侧边栏底部入口打开 */
export const useMediaLibrary = create(() => ({ open: false }))

export const openMediaLibrary = () => useMediaLibrary.setState({ open: true })

export const closeMediaLibrary = () => useMediaLibrary.setState({ open: false })
