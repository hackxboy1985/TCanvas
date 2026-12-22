/** 从实际提交的多模态请求按序取参考图，不把当前画布连线或输出文件算进历史引用。 */
export function taskContentImages(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const images: string[] = []
  for (const item of content) {
    if (item?.type !== 'image_url') continue
    const image: unknown = item.image_url
    const url = typeof image === 'string' ? image : image && typeof image === 'object' && 'url' in image ? image.url : null
    if (typeof url === 'string' && /^(?:https?:\/\/|\/(?!\/))/i.test(url.trim())) images.push(url.trim())
  }
  return images
}

/** 音频仅允许无凭据的 HTTP(S) 地址或站内绝对路径，拒绝浏览器会转成跨站地址的反斜线。 */
function safeAudioUrl(source: unknown): string | null {
  const raw = source && typeof source === 'object' && 'url' in source ? source.url : source
  if (typeof raw !== 'string') return null
  const url = raw.trim()
  if (/[\\\x00-\x1f\x7f]/.test(url)) return null
  if (/^\/(?!\/)/.test(url)) return url
  if (!/^https?:\/\/[^/]/i.test(url)) return null
  try {
    const parsed = new URL(url)
    return parsed.username || parsed.password ? null : url
  } catch {
    return null
  }
}

export type TaskAudioReference = { index: number; url: string }

/** 仅取实际请求的音频槽位；不合并重复来源，过滤不安全地址后仍保留原编号。 */
export function taskContentAudios(content: unknown, audios?: unknown): TaskAudioReference[] {
  const submitted: unknown[] = []
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item?.type === 'audio_url') submitted.push(item.audio_url)
    }
  }
  const sources: unknown[] = submitted.length ? submitted : Array.isArray(audios) ? audios : []
  return sources.flatMap((source, position) => {
    const url = safeAudioUrl(source)
    return url ? [{ index: position + 1, url }] : []
  })
}
