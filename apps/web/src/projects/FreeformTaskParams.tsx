import { useState } from 'react'
import { Button, Drawer, Group, Stack, Text } from '@mantine/core'
import { IconInfoCircle } from '@tabler/icons-react'
import type { CanvasTask } from './freeformRun'
import { $ } from '../canvas/i18n'

/** 画布顶栏任务状态的展示文案。 */
export const STATUS_LABELS: Record<CanvasTask['status'], string> = {
  RUNNING: '执行中',
  SUCCESS: '已完成',
  FAILED: '执行失败',
  UNKNOWN: '待核对',
  CANCELLED: '已取消',
}

/** 自由画布后台阶段的展示文案；未知阶段直接展示原值。 */
export const STAGE_LABELS: Record<string, string> = {
  DECIDE: '等待决策',
  DECIDING: '正在规划',
  WAITING: '等待生成',
  CHECKING: '正在核对',
  STOPPING: '正在停止',
  SCRIPT: '生成剧本',
  SPLIT: '拆分镜',
  PLAN: '准备规划',
  PLANNING: '规划镜头',
  ASSETS: '生成资产图',
  FRAME: '生成分镜首帧',
  VIDEO: '生成视频',
  SUCCESS: '已完成',
  FAILED: '执行失败',
  UNKNOWN: '状态不明',
  CANCELLED: '已取消',
}

/** 当前状态仅失败、待核对时展示错误码；历史事件独立展示，不按当前任务状态过滤。 */
export function ErrorCode({ code, status }: { code?: string | null; status?: CanvasTask['status'] }) {
  if (!code || (status && status !== 'FAILED' && status !== 'UNKNOWN')) return null
  return <Text className="freeform-error-code" size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
    {$('错误码')} · <code>{code}</code>
  </Text>
}

/** 顶栏「查看参数」按钮及右侧悬浮参数面板，只在关联后台任务的画布展示。 */
export default function FreeformTaskParams({ task }: { task: CanvasTask }): JSX.Element {
  const [opened, setOpened] = useState(false)
  const stage = STAGE_LABELS[task.stage] ?? task.stage
  return (
    <>
      <Button
        className="freeform-task-params-button"
        size="xs"
        variant="light"
        leftSection={<IconInfoCircle size={14} />}
        onClick={() => setOpened(true)}
      >
        {$('查看参数')}
      </Button>
      <Drawer
        className="freeform-task-params-drawer"
        opened={opened}
        onClose={() => setOpened(false)}
        position="right"
        size={380}
        zIndex={400}
        withOverlay={false}
        title={$('任务参数')}
      >
        <Stack className="freeform-task-params-content" gap="md">
          <Stack className="freeform-task-params-row" gap={2}>
            <Text className="freeform-task-params-label" size="xs" c="dimmed">{$('入口标识（entryKey）')}</Text>
            <Text className="freeform-task-params-value" size="sm" fw={500} style={{ wordBreak: 'break-all' }}>{task.entryKey || '—'}</Text>
          </Stack>
          <Stack className="freeform-task-params-row" gap={2}>
            <Text className="freeform-task-params-label" size="xs" c="dimmed">{$('技能标识（skillKey）')}</Text>
            <Text className="freeform-task-params-value" size="sm" fw={500} style={{ wordBreak: 'break-all' }}>{task.skillKey || '—'}</Text>
          </Stack>
          <Stack className="freeform-task-params-row" gap={2}>
            <Text className="freeform-task-params-label" size="xs" c="dimmed">{$('运行编号')}</Text>
            <Text className="freeform-task-params-value" size="sm" style={{ wordBreak: 'break-all' }}>{task.runId}</Text>
          </Stack>
          <Group className="freeform-task-params-status-row" gap="xl" align="flex-start" wrap="nowrap">
            <Stack className="freeform-task-params-row" gap={2}>
              <Text className="freeform-task-params-label" size="xs" c="dimmed">{$('任务状态')}</Text>
              <Text className="freeform-task-params-value" size="sm">{$(STATUS_LABELS[task.status])}</Text>
            </Stack>
            <Stack className="freeform-task-params-row" gap={2}>
              <Text className="freeform-task-params-label" size="xs" c="dimmed">{$('当前阶段')}</Text>
              <Text className="freeform-task-params-value" size="sm">{$(stage)}</Text>
            </Stack>
          </Group>
          <ErrorCode code={task.errorCode} status={task.status} />
        </Stack>
      </Drawer>
    </>
  )
}
