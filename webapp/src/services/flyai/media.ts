import { request } from './client.js'
import type { GeneratedAudioMeta, GeneratedImageMeta } from '../chat/markers.js'

/** 媒体库条目：服务端扫描会话里的生图/TTS 标记得到 */
export type MediaItem = {
  id: string
  kind: 'image' | 'audio'
  url: string
  meta: GeneratedImageMeta | GeneratedAudioMeta | null
  session_id: string
  session_title: string
  thread_id: string
  message_id: string
  updated_at: string
}

export const listMedia = async (params: { kind?: 'image' | 'audio'; limit?: number } = {}) => {
  const query = new URLSearchParams()
  if (params.kind) {
    query.set('kind', params.kind)
  }
  query.set('limit', String(params.limit ?? 300))
  return request<{ items: MediaItem[]; total: number }>(`/api/my/media?${query.toString()}`)
}
