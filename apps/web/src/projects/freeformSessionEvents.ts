import { z } from 'zod'
import type { RunSession } from './freeformRun'

export type SessionEvent = RunSession['events'][number]
export const phases = new Map([
  ['TASK_SUBMITTED', '已提交'], ['TASK_RUNNING', '执行中'],
  ['TASK_COMPLETED', '已完成'], ['TASK_FAILED', '执行失败'],
])

/** 主会话结束后仍可能有未回填的异步任务。 */
export function needsRefresh(session: RunSession) {
  if (session.status === 'RUNNING') return true
  const pending = new Set<string>()
  for (const { taskId, eventType } of session.events) {
    if (!taskId) continue
    if (eventType === 'TASK_SUBMITTED' || eventType === 'TASK_RUNNING') pending.add(taskId)
    if (eventType === 'TASK_COMPLETED' || eventType === 'TASK_FAILED') pending.delete(taskId)
  }
  return pending.size > 0
}

/** 管理员收到完整输入对象，会话只显示其中的用户文本。 */
export function userText(content: string) {
  if (!content.trimStart().startsWith('{')) return content
  let raw: unknown
  try { raw = JSON.parse(content) } catch { return content }
  const input = z.object({ prompt: z.string(), content: z.string().nullish() }).safeParse(raw)
  return input.success ? [input.data.prompt, input.data.content].filter(Boolean).join('\n') : content
}

const result = z.object({
  queueId: z.union([z.string(), z.number().int().safe()]).nullish(),
  status: z.union([z.string(), z.number()]).nullish(), reason: z.string().nullish(), fileUrl: z.string().nullish(),
})

/** 任务正文也可能是纯文本。仅为绝对 HTTP(S) 地址生成链接，不自动加载远程媒体。 */
export function taskResult(content: string) {
  if (!content.trimStart().startsWith('{')) return
  let raw: unknown
  try { raw = JSON.parse(content) } catch { return }
  const parsed = result.safeParse(raw)
  if (!parsed.success || !Object.keys(parsed.data).length) return
  const { fileUrl, ...fields } = parsed.data
  const url = fileUrl && /^https?:\/\//i.test(fileUrl) && URL.canParse(fileUrl) ? new URL(fileUrl) : null
  return { ...fields, href: url && !url.username && !url.password ? url.href : undefined }
}

export const isStoredResult = (event: SessionEvent) => event.resultType === 'OBJECT_STORAGE'

const planSchema = z.object({ items: z.array(z.object({
  content: z.string().trim().min(1),
  status: z.enum(['pending', 'in_progress', 'completed']),
  activeForm: z.string().trim().nullish(),
})) })

export const isPlanResult = (event: SessionEvent) => event.role === 'result' && event.eventType === 'PLAN'

/** 计划是完整快照，不能忽略异常条目后再统计完成比例。 */
export function parsePlan(content: string) {
  let raw: unknown
  try { raw = JSON.parse(content) } catch { return }
  return planSchema.safeParse(raw).data?.items
}

type Call = { event: SessionEvent; tasks: Map<string, SessionEvent>; output?: SessionEvent }
type Message = { event: SessionEvent; call?: Call }

/** 每轮独立索引调用；一个调用可有多个队列任务，按任务编号保留最新阶段。 */
export function conversation(events: SessionEvent[]) {
  // 会话每轮仅展示最后一次计划，隐藏对应的工具外壳；详情仍逐条保留。
  const plans = events.filter(isPlanResult)
  const planCalls = new Set(plans.map(event => event.callId).filter(Boolean))
  const calls = new Map<string, Call>()
  const messages: Message[] = []
  for (const event of events) {
    if (isPlanResult(event)) {
      if (event === plans[plans.length - 1]) messages.push({ event })
      continue
    }
    if ((event.role === 'call' || event.role === 'tool') && event.callId && planCalls.has(event.callId)) continue
    // 终止回执可能没有调用编号，不能因为没有对应卡片就隐藏失败原因。
    if (event.role === 'user' || event.role === 'assistant' || (!event.taskId && (event.role === 'error' || event.role === 'status'))) {
      messages.push({ event })
      continue
    }
    if (!event.taskId && !['call', 'tool', 'result'].includes(event.role)) continue
    let call = event.callId ? calls.get(event.callId) : undefined
    if (!call) {
      call = { event, tasks: new Map() }
      if (event.callId) calls.set(event.callId, call)
      messages.push({ event, call })
    }
    if (event.taskId) call.tasks.set(event.taskId, event)
    else if (event.role === 'result' || isStoredResult(event)) call.output = event
  }
  return messages
}

/** 只计算有起止证据的间隔；不同来源时钟倒置时不展示负耗时。 */
export function durations(events: SessionEvent[]) {
  const calls = new Map<string, number>()
  const tasks = new Map<string, number>()
  const elapsed = new Map<string, number>()
  let model: number | undefined
  for (const { id, at, role, callId, taskId, eventType } of events) {
    let start: number | undefined
    if (role === 'model') model = at
    if (role === 'assistant' || role === 'call' || role === 'error') {
      start = model
      model = undefined
    }
    if (role === 'call' && callId) calls.set(callId, at)
    if (taskId && eventType === 'TASK_SUBMITTED') tasks.set(taskId, at)
    if (taskId && (eventType === 'TASK_COMPLETED' || eventType === 'TASK_FAILED')) start = tasks.get(taskId)
    else if (callId && (role === 'result' || role === 'error')) start = calls.get(callId)
    if (start !== undefined && at >= start) elapsed.set(id, at - start)
  }
  return elapsed
}
