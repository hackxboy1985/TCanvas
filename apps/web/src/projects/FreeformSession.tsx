import { useEffect, useState } from 'react'
import { ActionIcon, Alert, Button, Drawer, Group, Loader, Modal, SegmentedControl, Stack, Text } from '@mantine/core'
import { IconHistory, IconRefresh } from '@tabler/icons-react'
import { $ } from '../canvas/i18n'
import { changeRun, getRunSession, type RunAction, type RunSession } from './freeformRun'
import { ErrorCode, STAGE_LABELS, STATUS_LABELS } from './FreeformTaskParams'
import { needsRefresh } from './freeformSessionEvents'
import { Timeline } from './FreeformSessionTimeline'

const POLL_MS = 3000

/** 仅在关联任务的顶栏挂载入口，未打开时不发请求。 */
export function SessionButton({ onClick }: { onClick: () => void }) {
  return <Button className="freeform-session-button" size="xs" variant="light" onClick={onClick}
    leftSection={<IconHistory className="freeform-session-icon" size={14} />}>{$('会话历史')}</Button>
}

/** 抽屉独立于预览/编辑分支，后台任务结束时保留历史和展开状态。 */
export function SessionDrawer({ runId, readOnlyView, hasChanges, onChanged, onClose }: {
  runId: string; readOnlyView?: boolean; hasChanges: () => boolean; onChanged: () => void; onClose: () => void
}) {
  const [session, setSession] = useState<RunSession>()
  const [details, setDetails] = useState(false)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [confirm, setConfirm] = useState<RunAction>()
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)
  const refresh = () => setTick(value => value + 1)

  // 确认期间冻结看到的 revision；请求串行执行，关闭和手动刷新均取消旧读取。
  useEffect(() => {
    if (confirm || busy) return
    const controller = new AbortController()
    let timer: number | undefined
    const load = async () => {
      try {
        const data = await getRunSession(runId, controller.signal)
        if (controller.signal.aborted) return
        if (!data.canViewDetails) setDetails(false)
        setSession(data)
        setError('')
        if (needsRefresh(data)) timer = window.setTimeout(load, POLL_MS)
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : $('无法读取会话'))
      }
    }
    void load()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [runId, tick, confirm, busy])

  // 跨用户只开放查看，执行详情权限不等同于干预权限。
  const canControl = !readOnlyView && session?.canViewDetails
  const submit = async () => {
    if (!canControl || !confirm || busy) return
    setActionError('')
    try {
      if (hasChanges()) throw new Error($('请先将画布修改保存到云端，再操作任务。'))
      setBusy(true)
      await changeRun(runId, confirm, session.revision)
      setSession(undefined)
      onChanged()
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : $('任务操作失败'))
    } finally {
      setBusy(false)
      setConfirm(undefined)
    }
  }
  const cancel = confirm === 'cancel'
  return <Drawer className="freeform-session-drawer" opened onClose={() => { if (!busy) onClose() }}
    position="right" size="min(460px, 100vw)" zIndex={400} radius={0} title={$('会话历史')}>
    <Stack className="freeform-session-body" gap="lg">
      <Group className="freeform-session-actions" gap="xs">
        <Text className="freeform-session-status" size="sm" fw={500} style={{ flex: 1 }}>
          {session && [$(STATUS_LABELS[session.status]), $(STAGE_LABELS[session.stage] ?? session.stage)].filter((v,i,a) => v && a.indexOf(v) === i).join(' · ')}
        </Text>
        <ActionIcon className="freeform-session-refresh" variant="subtle" aria-label={$('刷新会话')} onClick={refresh} disabled={busy}>
          <IconRefresh className="freeform-session-refresh-icon" size={16} />
        </ActionIcon>
        {canControl && session.canCancel && <Button className="freeform-session-stop" size="xs" variant="light" color="red"
          disabled={!!error || busy} onClick={() => setConfirm('cancel')}>{$('停止任务')}</Button>}
        {canControl && session.canRestart && <Button className="freeform-session-restart" size="xs"
          disabled={!!error || busy} onClick={() => setConfirm('restart')}>{$('重新发起')}</Button>}
      </Group>
      {session && <ErrorCode code={session.errorCode} status={session.status} />}
      {session?.canViewDetails && <SegmentedControl className="freeform-session-mode" fullWidth size="sm"
        value={details ? 'details' : 'chat'} onChange={value => setDetails(value === 'details')}
        data={[{ value: 'chat', label: $('会话') }, { value: 'details', label: $('执行详情') }]} />}
      {actionError && <Alert className="freeform-session-action-error" color="red" withCloseButton onClose={() => setActionError('')}>{actionError}</Alert>}
      {error && <Alert className="freeform-session-error" color="red" title={$('无法读取会话')}>
        {error}<Button className="freeform-session-retry" size="xs" variant="subtle" onClick={refresh}>{$('重试')}</Button>
      </Alert>}
      {session ? <Timeline runId={runId} session={session} details={session.canViewDetails && details} /> : !error && <Loader className="freeform-session-loading" size="sm" />}
    </Stack>
    <Modal className="freeform-session-confirm" opened={!!confirm} onClose={() => { if (!busy) setConfirm(undefined) }}
      centered zIndex={410} size="sm" title={cancel ? $('停止任务') : $('重新发起')}>
      <Text className="freeform-session-warning" size="sm">{cancel ? $('确定停止当前后台任务吗？') : $('确定重新发起任务吗？执行期间画布将切换为只读。')}</Text>
      <Group className="freeform-session-confirm-actions" mt="md" justify="flex-end">
        <Button className="freeform-session-dismiss" variant="subtle" disabled={busy} onClick={() => setConfirm(undefined)}>{$('取消')}</Button>
        <Button className="freeform-session-submit" color={cancel ? 'red' : 'blue'} loading={busy} onClick={submit}>
          {cancel ? $('确认停止') : $('确认重新发起')}
        </Button>
      </Group>
    </Modal>
  </Drawer>
}
