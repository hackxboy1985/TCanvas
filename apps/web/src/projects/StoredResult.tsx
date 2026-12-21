import { useEffect, useState } from 'react'
import { Text, UnstyledButton } from '@mantine/core'
import { $ } from '../canvas/i18n'
import { getRunResult } from './freeformRun'
import type { SessionEvent } from './freeformSessionEvents'

/** 只在展开期间持有完整结果；切换任务、视图或折叠时取消请求。 */
export function StoredResult({ runId, event }: { runId: string; event: SessionEvent }) {
  const { attemptId, callId } = event
  const [expanded, setExpanded] = useState(false)
  const [content, setContent] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!expanded) return
    const controller = new AbortController()
    const { signal } = controller
    getRunResult(runId, attemptId, callId, signal, event.id).then(result => {
      if (!signal.aborted) setContent(result.content)
    }).catch((reason: unknown) => {
      if (signal.aborted) return
      setExpanded(false)
      setError(reason instanceof Error && reason.message || $('无法读取完整结果'))
    })
    return () => controller.abort()
  }, [expanded, runId, attemptId, callId, event.id])

  return <>
    <UnstyledButton className="freeform-result-toggle" c="blue" fz="sm" w="fit-content" aria-expanded={expanded}
      onClick={() => { setContent(undefined); setError(''); setExpanded(!expanded) }}>
      {expanded ? $('收起完整结果') : error ? $('重试') : $('展开查看完整结果')}
    </UnstyledButton>
    {error && <Text className="freeform-result-error" role="alert" c="red" size="sm">{error}</Text>}
    {expanded && <Text className="freeform-result-text" size="sm" aria-busy={content === undefined}
      style={{ whiteSpace: 'pre-wrap', userSelect: 'text', maxHeight: '50vh', overflow: 'auto' }}>
      {content ?? $('正在读取完整结果…')}
    </Text>}
  </>
}
