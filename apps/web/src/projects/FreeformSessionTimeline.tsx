import { useState } from 'react'
import { Anchor, Group, Stack, Text, UnstyledButton } from '@mantine/core'
import { $, $t } from '../canvas/i18n'
import type { ResultScope, RunSession } from './freeformRun'
import { ErrorCode, STATUS_LABELS } from './FreeformTaskParams'
import { StoredResult } from './StoredResult'
import { isPlanResult, parsePlan, isStoredResult, conversation, durations, phases, taskResult, userText, type SessionEvent } from './freeformSessionEvents'

const roles: Record<SessionEvent['role'], string> = {
  system: '实际提示词', user: '用户', model: '模型', assistant: '助手', call: '入参',
  tool: '工具', result: '出参', error: '错误', status: '状态',
}
const PREVIEW_LENGTH = 360
const NO_ATTEMPT = '_long_run'

function toolLabel(event: SessionEvent) {
  return event.tool && /[\u3400-\u9fff]/.test(event.tool) ? event.tool : $('其他操作')
}

/** 关联业务任务只是可追溯引用，不作为新的队列状态或调用卡片。 */
function TaskReferences({ event }: { event: SessionEvent }) {
  return <>
    {event.userTaskId && <Text className="freeform-session-user-task-id" size="xs" c="dimmed">{$('用户任务号')} · {event.userTaskId}</Text>}
    {!!event.taskIds?.length && <Text className="freeform-session-task-refs" size="xs" c="dimmed">{$('业务任务号')} · {event.taskIds.join(', ')}</Text>}
  </>
}

/** 原文始终按文本渲染，按事件独立收展。 */
function Content({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false)
  const long = text.length > PREVIEW_LENGTH || text.split('\n', 9).length > 8
  return <>
    <Text className="freeform-session-content" size="sm" style={{ whiteSpace: 'pre-wrap', userSelect: 'text' }}>
      {long && !expanded ? text.slice(0, PREVIEW_LENGTH).split('\n', 8).join('\n') + '…' : text}
    </Text>
    {long && <UnstyledButton className="freeform-session-toggle" c="blue" fz="sm" w="fit-content"
      aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? $('收起') : $('展开全文')}</UnstyledButton>}
  </>
}

const planLabels = { pending: '待执行', in_progress: '执行中', completed: '已完成' }

/** 只依据结果中的状态统计完成数，不从轮次终态推算。 */
function Plan({ event, expanded = false }: { event: SessionEvent; expanded?: boolean }) {
  const items = parsePlan(event.content)
  if (!items) return <Text className="freeform-plan-error" size="sm" c="red">{$('计划格式异常，无法显示进度。')}</Text>
  const completed = items.filter(item => item.status === 'completed').length
  return <details className="freeform-session-plan" open={expanded} style={{ overflowWrap: 'anywhere' }}>
    <summary className="freeform-plan-summary" style={{ cursor: 'pointer', fontSize: 'var(--mantine-font-size-sm)', fontWeight: 600 }}>
      {$('执行计划')} · {$('已完成')} {completed}/{items.length}
    </summary>
    <ol className="freeform-plan-items" style={{ marginBlock: 6, paddingInlineStart: 24 }}>
      {items.map(({ content, status, activeForm }, index) => <li className="freeform-plan-item" key={index}>
        <Text className="freeform-plan-state" span size="sm" fw={status === 'in_progress' ? 600 : 400}>{$(planLabels[status])} · </Text>
        <Text className="freeform-plan-content" span size="sm">{content}</Text>
        {status === 'in_progress' && activeForm && activeForm !== content &&
          <Text className="freeform-plan-active" size="xs" c="dimmed">{activeForm}</Text>}
      </li>)}
    </ol>
  </details>
}

function TaskResult({ event }: { event: SessionEvent }) {
  const data = isStoredResult(event) ? undefined : taskResult(event.content)
  const phase = phases.get(event.eventType ?? '')
  const id = event.taskId ?? data?.queueId
  return <Stack className="freeform-session-task" gap={4}>
    <Text className="freeform-session-task-label" fw={500} size="sm">
      {[$('任务结果'), event.taskType, id != null && '#' + id, phase ? $(phase) : data?.status].filter(Boolean).join(' · ')}
    </Text>
    <ErrorCode code={event.errorCode} />
    {!data && <Content text={event.content} />}
    {data?.reason && <Content text={data.reason} />}
    {data?.href && <Anchor className="freeform-session-link" size="sm" href={data.href} target="_blank" rel="noopener noreferrer">{$('查看结果')}</Anchor>}
  </Stack>
}

/** 会话中不渲染系统提示词、模型与原始调用参数。任务结果在卡片折叠时仍可访问。 */
function Conversation({ scope, events, fullInput }: { scope: ResultScope; events: SessionEvent[]; fullInput: boolean }) {
  return <>{conversation(events).map(({ event, call }) => {
    if (isPlanResult(event)) return <Plan key="plan" event={event} expanded />
    if (!call) return <Stack className="freeform-session-message" key={event.id} gap={4}
      style={{ overflowWrap: 'anywhere', alignSelf: event.role === 'user' ? 'flex-end' : 'flex-start', maxWidth: '92%' }}>
      <Text className="freeform-session-author" size="xs" fw={600} c={event.role === 'error' ? 'red' : undefined}>
        {$(roles[event.role])}{event.tool && ' · ' + toolLabel(event)} · {new Date(event.at).toLocaleTimeString()}
      </Text>
      {event.role === 'error' && event.content.endsWith('DEADLINE') && <Text className="freeform-session-deadline" size="sm" c="red">{$('后台执行已超时，未收到完整结果。')}</Text>}
      <ErrorCode code={event.errorCode} />
      <TaskReferences event={event} />
      {(!event.errorCode || event.content !== event.errorCode) && <Content text={fullInput && event.role === 'user' ? userText(event.content) : event.content} />}
    </Stack>
    const output = call.output && !isStoredResult(call.output) && taskResult(call.output.content)
    return <Stack className="freeform-session-operation" key={event.id} gap={8} p={12} bg="var(--mantine-color-default-hover)" style={{ overflowWrap: 'anywhere' }}>
      <details className="freeform-session-tool">
        <summary className="freeform-session-summary" style={{ cursor: 'pointer', fontSize: 'var(--mantine-font-size-sm)' }}>
          {$('工具调用')} · {toolLabel(event)}
        </summary>
        <Text className="freeform-session-at" size="xs" c="dimmed">{new Date(event.at).toLocaleString()}</Text>
        {call.output && !output && !isStoredResult(call.output) && <Content text={call.output.content} />}
      </details>
      {call.output && !output && <ErrorCode code={call.output.errorCode} />}
      {call.output && isStoredResult(call.output) && <>
        <Content text={call.output.content} />
        <StoredResult scope={scope} event={call.output} />
      </>}
      {Array.from(call.tasks.values(), task => <Stack className="freeform-session-task-result" key={task.id} gap={4}>
        <TaskResult event={task} />
        {isStoredResult(task) && <StoredResult scope={scope} event={task} />}
      </Stack>)}
      {call.output && output && <TaskResult event={call.output} />}
    </Stack>
  })}</>
}

function EventRow({ scope, event, elapsed }: { scope: ResultScope; event: SessionEvent; elapsed?: number }) {
  const phase = phases.get(event.eventType ?? '')
  return <Stack className="freeform-session-event" gap={4} pl={12} style={{ overflowWrap: 'anywhere', borderLeft: '1px solid var(--mantine-color-default-border)' }}>
    <Group className="freeform-session-meta" justify="space-between" gap={4}>
      <Text className="freeform-session-role" size="xs" fw={600} c={event.role === 'error' || event.eventType === 'TASK_FAILED' ? 'red' : undefined}>
        {phase ? $(phase) : $(roles[event.role])}{(event.tool || event.role === 'call' || event.role === 'tool') && ' · ' + toolLabel(event)}
      </Text>
      <Text className="freeform-session-time" size="xs" c="dimmed">{new Date(event.at).toLocaleTimeString()}
        {elapsed !== undefined && ' · ' + $('耗时') + ' ' + elapsed + ' ms'}
      </Text>
    </Group>
    {event.providerKind === 'remote' && <Text className="freeform-session-provider" size="xs" c="dimmed">{$('调用来源')} · RemoteTools</Text>}
    {event.toolKey && <Text className="freeform-session-tool-key" size="xs" c="dimmed">{$('FC 方法')} · {event.toolKey}</Text>}
    {event.module && <Text className="freeform-session-module" size="xs" c="dimmed">{$('执行模块')} · {event.module}</Text>}
    {event.method && <Text className="freeform-session-method" size="xs" c="dimmed">{$('执行方法')} · {event.method}</Text>}
    {event.callId && <Text className="freeform-session-call" size="xs" c="dimmed">{$('调用编号')} · {event.callId}</Text>}
    {event.operationId && <Text className="freeform-session-operation-id" size="xs" c="dimmed">{$('操作编号')} · {event.operationId}</Text>}
    {event.deliveryId && <Text className="freeform-session-delivery-id" size="xs" c="dimmed">{$('交付编号')} · {event.deliveryId}</Text>}
    {event.phase && <Text className="freeform-session-phase" size="xs" c="dimmed">{$('执行阶段')} · {event.phase}</Text>}
    {event.claimVersion != null && <Text className="freeform-session-claim" size="xs" c="dimmed">{$('领取版本')} · {event.claimVersion}</Text>}
    {event.attemptId !== NO_ATTEMPT && (event.phase || event.operationId || event.errorCode) &&
      <Text className="freeform-session-attempt" size="xs" c="dimmed">{$('轮次编号')} · {event.attemptId}</Text>}
    <TaskReferences event={event} />
    {event.taskId && !isStoredResult(event) && taskResult(event.content)
      ? <TaskResult event={event} /> : <ErrorCode code={event.errorCode} />}
    {isPlanResult(event) ? <Plan event={event} /> : (!event.errorCode || event.content !== event.errorCode) && <Content text={event.content} />}
    {isStoredResult(event) && <StoredResult scope={scope} event={event} />}
  </Stack>
}

/** 历史轮次仅采用实际记录的状态，不用当前状态反推历史结果。 */
export function Timeline({ runId, session, details }: { runId: string; session: RunSession; details: boolean }) {
  const scope = { runId, ownerId: session.ownerId }
  const groups = new Map<string, SessionEvent[]>()
  for (const event of session.events) {
    const events = groups.get(event.attemptId)
    if (events) events.push(event)
    else groups.set(event.attemptId, [event])
  }
  if (!groups.size) return <Text className="freeform-session-empty" size="sm" c="dimmed">{$('该任务暂无会话记录。')}</Text>
  let round = 0
  return <>{Array.from(groups, ([key, events], index) => {
    const title = key === NO_ATTEMPT ? $('整单状态') : $t('第 {{count}} 轮', { count: ++round })
    const lastStatus = events.reduce((status, event) => event.role === 'status' && !event.taskId ? event.content : status, '')
    const elapsed = details ? durations(events) : undefined
    const status = index === groups.size - 1 ? $(STATUS_LABELS[session.status]) : lastStatus || $('未记录状态')
    return <Stack className="freeform-session-round" key={key} gap="md">
      <Text className="freeform-session-heading" size="sm" fw={600} lineClamp={2} style={{ overflowWrap: 'anywhere' }}>
        {title} · {new Date(events[0].at).toLocaleString()} · {status}
      </Text>
      {session.canViewDetails && elapsed ? events.map(event => <EventRow scope={scope} key={event.id} event={event} elapsed={elapsed.get(event.id)} />)
        : <Conversation scope={scope} events={events} fullInput={session.canViewDetails} />}
    </Stack>
  })}</>
}
