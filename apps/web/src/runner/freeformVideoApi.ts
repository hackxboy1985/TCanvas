import { z } from 'zod'
import { $ } from '../canvas/i18n'

const id = z.string().regex(/^[1-9]\d*$/)
const envelope = z.object({ code: z.number(), msg: z.string().optional(), data: z.unknown() })
const receipt = z.object({ taskId: id })
const result = receipt.extend({ pending: z.boolean(), videoUrl: z.string().url().regex(/^https?:\/\//i).nullish() })
const REQUEST_TIMEOUT_MS = 60_000

/** 服务端明确拒绝与网络中断不同，后者不能据此判定任务未受理。 */
export class VideoRejected extends Error {}

/** 自由画布接口使用 Lens 登录态，POST 不重试，轮询不读缓存。 */
async function request(canvasId: string, path: string, body?: string) {
  if (!id.safeParse(canvasId).success) throw new Error($('云端画布编号无效'))
  const token = document.cookie.match(/(?:^|;\s*)Admin-Token=([^;]+)/)?.[1]
  const headers = new Headers()
  if (token) headers.set('Authorization', 'Bearer ' + decodeURIComponent(token))
  if (body) headers.set('Content-Type', 'application/json')
  const response = await fetch('/api/canvas/freeform/canvases/' + canvasId + '/videoNode/' + path, {
    method: body ? 'POST' : 'GET', headers, body, cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error($('视频任务请求失败') + ' (HTTP ' + response.status + ')')
  const parsed = envelope.safeParse(await response.json())
  if (!parsed.success) throw new Error($('视频任务响应格式无效'))
  if (parsed.data.code !== 200) throw new VideoRejected(parsed.data.msg || $('视频任务请求失败') + ' ' + parsed.data.code)
  return parsed.data.data
}

/** 全程保留长整型任务号的原始字符串。 */
export async function submitVideo(canvasId: string, body: string) {
  const parsed = receipt.safeParse(await request(canvasId, 'submit', body))
  if (!parsed.success) throw new Error($('视频任务回执缺少有效任务编号'))
  return parsed.data.taskId
}

/** 只接受当前任务的明确待处理或已产出结果。 */
export async function queryVideo(canvasId: string, taskId: string) {
  if (!id.safeParse(taskId).success) throw new Error($('视频任务编号无效'))
  const parsed = result.safeParse(await request(canvasId, 'tasks/' + taskId))
  if (!parsed.success || parsed.data.taskId !== taskId) throw new Error($('视频任务结果或编号无效'))
  if (parsed.data.pending) return null
  if (!parsed.data.videoUrl) throw new Error($('视频任务已结束但未返回视频地址'))
  return parsed.data.videoUrl
}
