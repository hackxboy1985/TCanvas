import { createContext } from 'react'

/** undefined 表示剧画布，null 表示尚无云端归属的本地草稿。 */
export const FreeCanvasTaskScope = createContext<number | null | undefined>(undefined)

/** 仅使用服务端返回的云画布编号，避免 URL 参数或精度损失造成串画布。 */
export function freeCanvasTaskId(id?: string): number | null {
  const value = Number(id)
  return Number.isSafeInteger(value) && value > 0 && String(value) === id ? value : null
}

/** 列表结果可能仅提供文件地址，不带分镜任务的结构化媒体字段。 */
export function taskMediaType(url: string, fileType?: string): 'image' | 'video' {
  return fileType === 'video' || /\.(mp4|webm|mov|m4v)(?:[?#]|$)/i.test(url) ? 'video' : 'image'
}
