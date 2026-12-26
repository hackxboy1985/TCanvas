import { createContext } from 'react'

/** undefined 表示剧画布，null 表示尚无云端归属的本地草稿。 */
export const FreeCanvasTaskScope = createContext<string | null | undefined>(undefined)

/** 云画布与节点归属均为正 Long。字符串全程保真，拒绝已发生精度损失的数字。 */
export function freeCanvasTaskId(id?: unknown): string | null {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0 ? String(id) : null
  if (typeof id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(id)) return null
  return id.length === 19 && id > '9223372036854775807' ? null : id
}

/** 列表结果可能仅提供文件地址，不带分镜任务的结构化媒体字段。 */
export function taskMediaType(url: string, fileType?: string): 'image' | 'video' {
  return fileType === 'video' || /\.(mp4|webm|mov|m4v)(?:[?#]|$)/i.test(url) ? 'video' : 'image'
}
