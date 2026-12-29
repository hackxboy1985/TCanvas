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
      imageUrl: mediaUrl, videoUrl: mediaUrl, audioUrl: mediaUrl, audioId: id.nullish(),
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
const taskStatus = z.enum(['RUNNING', 'SUCCESS', 'FAILED', 'UNKNOWN', 'CANCELLED'])
const task = z.object({
  runId: z.string().min(1),
  status: taskStatus,
  errorCode: id.nullish(),
  stage: z.string().min(1),
  entryKey: z.string().min(1),
  // 未绑定技能的长任务仅使用公共提示词，后端显式返回空串。
  skillKey: z.string(),
})
const sessionEvent = z.object({
  id, attemptId: id, at: z.number().int(), content: z.string(),
  errorCode: id.nullish(),
  operationId: id.nullish(), phase: id.nullish(), taskIds: id.array().nullish(),
  deliveryId: id.nullish(),
  providerKind: z.literal('remote').nullish(), toolKey: id.nullish(),
  module: z.enum(['executor', 'runtime', 'events', 'service']).nullish(), method: id.nullish(),
  userTaskId: id.nullish(),
  claimVersion: z.number().int().nonnegative().nullish(),
  role: z.enum(['system', 'user', 'model', 'assistant', 'call', 'tool', 'result', 'error', 'status']),
  tool: z.string().nullish(), callId: z.string().nullish(), resultType: z.string().nullish(),
  eventType: z.string().nullish(), taskId: id.nullish(), taskType: z.string().nullish(),
})
const session = z.object({
  // 仅跨用户查看时由服务端返回真实归属；不读取地址栏中的用户编号。
  ownerId: z.string().regex(/^[1-9][0-9]*$/).optional(),
  sessionId: z.string().nullish(), status: taskStatus, stage: z.string(), events: sessionEvent.array(),
  errorCode: id.nullish(),
  canViewDetails: z.boolean(), canCancel: z.boolean(), canRestart: z.boolean(), revision: z.number().int().nonnegative(),
})
export type RunSession = z.infer<typeof session>
export type RunAction = 'cancel' | 'restart'
const summary = z.object({
  canvasId: canvasKey, name: z.string(), version: z.number().int().nonnegative(), task: task.nullish(),
  projectName: z.string().trim().nullish(), projectGroupName: z.string().trim().nullish(), projectGroupId: id.nullish(),
})
const detail = summary.extend({ flow: snapshot, editable: z.boolean(), readOnlyView: z.boolean().optional() })
export type CanvasTaskStatus = z.infer<typeof taskStatus>
export type CanvasTask = z.infer<typeof task>
export type CanvasSummary = z.infer<typeof summary>
export type CanvasFlow = { nodes: Node[]; edges: Edge[]; viewport: Viewport }
export type CloudCanvas = CanvasSummary & { editable: boolean; readOnlyView?: boolean; flow: CanvasFlow }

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

/** 音色编号由服务端以字符串传输，避免大整数精度损失。 */
const voicePage = z.object({
  rows: z.array(z.object({
    audioId: id, name: z.string().trim().min(1), url: z.string().url().regex(/^https?:\/\//i),
  })),
  total: z.number().int().nonnegative(),
})
export type VoicePage = z.infer<typeof voicePage>

/** 按名称分页加载可试听的系统音色。 */
export function listVoices(pageNum: number, keyword: string, signal: AbortSignal): Promise<VoicePage> {
  const query = new URLSearchParams({ pageNum: String(pageNum), keyword: keyword.trim() })
  return request('/api/canvas/freeform/voices?' + query, voicePage, { signal })
}

/** 任务只用于定位画布，后续读写都使用同一个画布编号。 */
export async function resolveRunCanvas(runId: string, signal: AbortSignal): Promise<string> {
  if (!z.string().uuid().safeParse(runId).success) throw new Error($('运行编号无效'))
  const result = await request('/api/canvas/freeform/runs/' + runId, z.object({ canvasId: canvasKey }), { signal })
  return result.canvasId
}

/** 只读取该后台任务的会话，不通过编辑器聊天通道。 */
export function getRunSession(runId: string, signal: AbortSignal): Promise<RunSession> {
  return request('/api/canvas/freeform/runs/' + encodeURIComponent(runId) + '/session', session, { signal })
}

/** 会话中的完整结果按任务及服务端确认的归属读取。 */
export type ResultScope = { runId: string; ownerId?: string }

/** 仅在展开时读取本次调用的完整文本，授权沿用画布请求。 */
export function getRunResult({ runId, ownerId }: ResultScope,
  event: Pick<RunSession['events'][number], 'attemptId' | 'callId' | 'id'>, signal: AbortSignal) {
  const { attemptId, callId, id: eventId } = event
  const query = new URLSearchParams(callId ? { attemptId, callId } : { attemptId, eventId })
  if (ownerId) query.set('ownerId', ownerId)
  return request('/api/lens/background-agent/results/' + encodeURIComponent(runId) + '?' + query,
    z.object({ content: z.string() }), { signal })
}

/** 使用用户确认时看到的版本，冲突时不得自动重放操作。 */
export async function changeRun(runId: string, action: RunAction, revision: number): Promise<void> {
  await request('/api/canvas/freeform/runs/' + encodeURIComponent(runId) + '/' + action, z.unknown(), {
    method: 'POST', body: JSON.stringify({ revision }),
  })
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

export function createCanvas(name: string, flow: CanvasFlow, projectGroupName?: string): Promise<CloudCanvas> {
  return request(root, detail, { method: 'POST', body: JSON.stringify({ name: name.trim(), flow, projectGroupName: projectGroupName?.trim() || undefined }) })
}

export async function deleteCanvas({ canvasId, version }: CanvasSummary): Promise<void> {
  await request(resource(canvasId) + '?version=' + version, z.unknown(), { method: 'DELETE' })
}
