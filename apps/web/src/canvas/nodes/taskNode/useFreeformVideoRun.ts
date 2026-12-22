import { useState } from 'react'
import { runFreeformVideo } from '../../../runner/freeformVideoRunner'
import { useRFStore } from '../../store'
import type { FreeformVideoParams } from './freeformVideo'

/** 弹窗和画布执行共用唯一的保存、提交、轮询链路，不自动提交上游生图。 */
export function useFreeformVideoRun(id: string, enabled: boolean, data: Record<string, unknown>) {
  const [submitting, setSubmitting] = useState(false)
  const busy = submitting || data.status === 'running' || data.status === 'queued'
  async function run(prompt: string, params: FreeformVideoParams) {
    if (!enabled || busy) return
    setSubmitting(true)
    try {
      if (!data.freeformVideoPending) useRFStore.getState().updateNodeData(id, { prompt, ...params })
      await runFreeformVideo(id, useRFStore.getState)
    } finally {
      setSubmitting(false)
    }
  }
  return { run, busy }
}
