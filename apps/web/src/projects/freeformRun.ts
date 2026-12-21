import type { Node, Edge, Viewport } from '@xyflow/react'
import { z } from 'zod'
import { $ } from '../canvas/i18n'

const coordinate = z.number().finite()
const position = z.object({ x: coordinate, y: coordinate })
const id = z.string().min(1)
const mediaUrl = z.string().url().regex(/^https?:\/\//i).or(z.literal('')).nullish()

/** 校验基本结构，保留编辑器业务数据、模型参数和边句柄。 */
const snapshot = z.object({
  nodes: z.array(z.object({
    id, position, parentId: id.optional(),
    data: z.object({
      label: z.string().nullish(), kind: z.string().nullish(), prompt: z.string().nullish(),
      imageUrl: mediaUrl, videoUrl: mediaUrl,
    }).passthrough(),
  }).passthrough()),
  edges: z.array(z.object({ id, source: id, target: id }).passthrough()),
  viewport: position.extend({ zoom: coordinate.positive() }),
}).refine(({ nodes, edges }) => {
  const ids = new Set(nodes.map(node => node.id))
  return ids.size === nodes.length && new Set(edges.map(edge => edge.id)).size === edges.length
    && edges.every(edge => ids.has(edge.source) && ids.has(edge.target))
})

const root = '/api/canvas/freeform/canvases'
const canvasKey = z.string().regex(/^[A-Za-z0-9_-]+$/)
/** 关联后台成片任务时返回的状态，普通自由画布没有 task 字段。 */
const taskStatus = z.enum(['RUNNING', 'SUCCESS', 'FAILED', 'UNKNOWN'])
const task = z.object({ runId: z.string().min(1), status: taskStatus })
const summary = z.object({ canvasId: canvasKey, name: z.string(), version: z.number().int().nonnegative(), task: task.nullish() })
const detail = summary.extend({ flow: snapshot, editable: z.boolean() })
export type CanvasTaskStatus = z.infer<typeof taskStatus>
export type CanvasTask = z.infer<typeof task>
export type CanvasSummary = z.infer<typeof summary>
export type CanvasFlow = { nodes: Node[]; edges: Edge[]; viewport: Viewport }
export type CloudCanvas = CanvasSummary & { editable: boolean; flow: CanvasFlow }

export class CanvasConflict extends Error {
  constructor() { super($('版本冲突，当前修改已保留。请另开标签页查看最新版本。')) }
}

/** 同时处理 HTTP 状态与业务码。冲突时不重试、不覆盖编辑区。 */
async function request<T>(path: string, schema: z.ZodType<T>, options: RequestInit = {}): Promise<T> {
  const token = document.cookie.match(/(?:^|;\s*)Admin-Token=([^;]+)/)?.[1]
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = 'Bearer ' + decodeURIComponent(token)
  if (options.body) headers['Content-Type'] = 'application/json'
  const response = await fetch(path, { method: 'GET', cache: 'no-store', headers, ...options })
  if (response.status === 409) throw new CanvasConflict()
  if (!response.ok) throw new Error($('画布请求失败') + ' (HTTP ' + response.status + ')')
  const body: unknown = await response.json().catch(() => null)
  const result = z.object({ code: z.number(), msg: z.string().optional(), data: z.unknown() }).safeParse(body)
  if (!result.success) throw new Error($('画布响应无效'))
  if (result.data.code === 409) throw new CanvasConflict()
  if (result.data.code !== 200) throw new Error(result.data.msg || $('画布请求失败'))
  const data = schema.safeParse(result.data.data)
  if (!data.success) throw new Error($('画布数据无效'))
  return data.data
}

/** 任务只用于定位画布，后续读写都使用同一个画布编号。 */
export async function resolveRunCanvas(runId: string, signal: AbortSignal): Promise<string> {
  if (!z.string().uuid().safeParse(runId).success) throw new Error($('运行编号无效'))
  const result = await request('/api/canvas/freeform/runs/' + runId, z.object({ canvasId: canvasKey }), { signal })
  return result.canvasId
}

function resource(canvasId: string): string {
  if (!canvasKey.safeParse(canvasId).success) throw new Error($('画布编号无效'))
  return root + '/' + encodeURIComponent(canvasId)
}

export function canvasHref(canvasId?: string): string {
  const params = new URLSearchParams({ free: '1' })
  const lang = new URLSearchParams(window.location.search).get('lang')
  if (lang) params.set('lang', lang)
  if (canvasId) params.set('canvasId', canvasId)
  return '/canvas/?' + params.toString()
}

export async function getCanvas(canvasId: string, signal: AbortSignal): Promise<CloudCanvas> {
  return request(resource(canvasId), detail.refine(item => item.canvasId === canvasId), { signal })
}

export function saveCanvas({ canvasId, version }: CanvasSummary, flow: CanvasFlow): Promise<CloudCanvas> {
  return request(resource(canvasId), detail.refine(item => item.canvasId === canvasId), {
    method: 'POST', body: JSON.stringify({ version, flow }),
  })
}

export function listCanvases(signal: AbortSignal): Promise<CanvasSummary[]> {
  return request(root, summary.array(), { signal })
}

export function createCanvas(name: string, flow: CanvasFlow): Promise<CloudCanvas> {
  return request(root, detail, { method: 'POST', body: JSON.stringify({ name, flow }) })
}

export async function deleteCanvas({ canvasId, version }: CanvasSummary): Promise<void> {
  await request(resource(canvasId) + '?version=' + version, z.unknown(), { method: 'DELETE' })
}
