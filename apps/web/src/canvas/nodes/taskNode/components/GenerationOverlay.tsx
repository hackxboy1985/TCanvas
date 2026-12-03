import React from 'react'
import { Group, Loader, Progress, Text } from '@mantine/core'
import { $ } from '../../../i18n'
import { useCanvasLanguage } from '../../../i18n/useCanvasLanguage'

type GenerationOverlayProps = {
  visible: boolean
  status: 'idle' | 'queued' | 'running' | 'success' | 'error' | 'canceled'
  progress?: number | null
}

function clampProgress(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return null
  return Math.max(0, Math.min(100, num))
}

export function GenerationOverlay({ visible, status, progress }: GenerationOverlayProps) {
  // 订阅画布语言：本组件被 React.memo 缓存且含 $('生成中') 等文案，必须自行订阅才能即时切换
  useCanvasLanguage()
  if (!visible) return null
  const pct = clampProgress(progress)
  const label =
    status === 'queued' ? $('排队中') :
    status === 'running' ? $('生成中') :
    $('处理中')
  const showProgressBar = pct !== null && status !== 'queued'

  return (
    <div className="tc-task-node__gen-overlay" aria-label="generation-overlay">
      <div className="tc-task-node__gen-overlay-sheen" aria-hidden="true" />
      <div className="tc-task-node__gen-overlay-body">
        {!showProgressBar && (
          <Group className="tc-task-node__gen-overlay-title" gap={8}>
            <Loader className="tc-task-node__gen-overlay-loader" size="xs" variant="dots" />
            <Text className="tc-task-node__gen-overlay-text" size="xs" fw={600}>
              {label}
            </Text>
          </Group>
        )}
        {showProgressBar && (
          <Progress
            className="tc-task-node__gen-overlay-progress"
            value={pct ?? 0}
            size="sm"
            radius="md"
            styles={{
              root: { background: 'rgba(255,255,255,0.10)' },
              section: { transition: 'width 180ms ease' },
            }}
          />
        )}
      </div>
    </div>
  )
}

export default React.memo(GenerationOverlay)
