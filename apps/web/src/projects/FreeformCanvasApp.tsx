/**
 * 自由节点画布入口（不绑定 Lens 剧项目）。
 *
 * <p>入口：Lens 画布首页以 /canvas/?free=1（本地草稿）或 /canvas/?free=1&canvasId=...（云端画布）打开，
 * 也支持嵌入在 Lens 画布页 iframe 中。画布只渲染自由节点编排，不加载剧/集/分镜等 Lens 项目数据；
 * 转剧本、拆分镜走 Lens 免剧接口（/api/canvas/novelToScript、/api/canvas/splitShot），
 * 鉴权沿用同源 Admin-Token cookie。</p>
 *
 * <p>本地模式草稿保存在本机浏览器（localStorage，按 Lens userId 隔离），刷新/重开可恢复；
 * 云端模式读写 /api/canvas/freeform/canvases。嵌入态左上角显示「返回列表」回 Lens 画布首页，不显示画布内「返回短剧」。</p>
 */
import { FreeCanvasTaskScope, freeCanvasTaskId } from '../canvas/utils/freeCanvasTaskScope'
import { adoptFreeCanvasResult } from '../canvas/utils/adoptFreeCanvasResult'
import { TaskResultDrawer, type TaskResultTarget } from '../canvas/components/TaskResultDrawer'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ReactFlow, Controls, Handle, Position, type NodeProps } from '@xyflow/react'
import { toOssResponsiveUrl } from '../canvas/utils/ossResponsive'
import { ShotOrderHeader, freeVideoShotOrder, shotPreviewLabel } from '../canvas/nodes/taskNode/components/ShotOrderHeader'
import { canvasHref, getCanvas, resolveRunCanvas, type CanvasTask, type CloudCanvas } from './freeformRun'
import { CloudLibrary, CloudSave } from './FreeformCloudControls'
import { SessionButton, SessionDrawer } from './FreeformSession'
import FreeformTaskParams from './FreeformTaskParams'
import { Alert, Badge, Button, Center, Group, Loader, Menu, Modal, Stack, Text } from '@mantine/core'
import {
  IconArrowLeft,
  IconFileText,
  IconLayoutGrid,
  IconMusic,
  IconPhoto,
  IconPlus,
  IconVideo,
} from '@tabler/icons-react'
import Canvas, { type CanvasHandle } from '../canvas/Canvas'
import ParamModal from '../ui/ParamModal'
import PreviewModal from '../ui/PreviewModal'
import { ToastHost } from '../ui/toast'
import { useFreeformSplit } from './useFreeformSplit'
import { isInHostIframe } from '../utils/iframeHost'
import CanvasReturnListButton from './CanvasReturnListButton'
import { getLensCurrentUserId } from '../api/lens'
import { usePromptEditorAdmin } from '../auth/usePromptEditorAdmin'
import { persistToLocalStorage, restoreFromLocalStorage, useRFStore } from '../canvas/store'
import { useUIStore } from '../ui/uiStore'
import { $, $t } from '../canvas/i18n'

/** 本机草稿存储 key 前缀（后面拼 Lens userId，按账号隔离） */
const FREEFORM_DRAFT_KEY_PREFIX = 'lens_freeform_canvas_v1'

/** 草稿自动保存防抖（毫秒）：节点/连线引用变化后合并写入，避免拖动过程中频繁序列化 */
const DRAFT_SAVE_DEBOUNCE_MS = 600

/** 可添加的自由节点类型（与 AddNodePanel 保持一致，不含仅 lens 业务可用的节点） */
const ADD_NODE_ITEMS = [
  { kind: 'text', label: '文本', Icon: IconFileText },
  { kind: 'image', label: '图像', Icon: IconPhoto },
  { kind: 'storyboard', label: '分镜编辑', Icon: IconLayoutGrid },
  { kind: 'video', label: '视频', Icon: IconVideo },
  { kind: 'audio', label: '音频', Icon: IconMusic },
] as const

/** 生成按用户隔离的草稿 key */
function buildFreeformDraftKey(userId: string): string {
  return `${FREEFORM_DRAFT_KEY_PREFIX}:${userId}`
}

/**
 * 自由节点画布页。
 *
 * @returns 画布页（无剧上下文、本机草稿）
 */
export default function FreeformCanvasApp(): JSX.Element {
  const params = new URLSearchParams(window.location.search)
  const runId = params.get('runId')
  const canvasId = params.get('canvasId')
  if (runId === null && canvasId === null) return <CanvasEditor />
  return <CloudEntry runId={runId} canvasId={canvasId} />
}

/** 快照使用独立节点，避免挂载编辑工具、快捷键和任务执行器。 */
function PreviewNode({ data, id }: NodeProps): JSX.Element {
  const label = String(data.label || data.kind || id)
  const order = data.kind === 'video' ? freeVideoShotOrder(data.shotIndex) : undefined
  const caption = order === undefined ? label : shotPreviewLabel(String(data.label || ''), order)
  const image = data.kind !== 'audio' && typeof data.imageUrl === 'string' ? data.imageUrl : ''
  const video = typeof data.videoUrl === 'string' ? data.videoUrl : ''
  return (
    <Stack className="freeform-preview-node" gap="xs" p="sm" bg="var(--mantine-color-body)" w={320} style={{ borderRadius: 10 }}>
      <Handle type="target" position={Position.Left} />
      {order !== undefined && <ShotOrderHeader order={order} zoom={1} />}
      {caption && <Text className="freeform-preview-label" fw={600}>{caption}</Text>}
      {image && <a className="freeform-preview-link" href={image} target="_blank" rel="noreferrer">
        <img className="freeform-preview-image" src={toOssResponsiveUrl(image, 320)} alt={label} width="100%" loading="lazy" />
      </a>}
      {data.kind === 'audio' && typeof data.audioUrl === 'string' && data.audioUrl && (
        <audio className="freeform-preview-audio nodrag" controls src={data.audioUrl} preload="none" />
      )}
      {video && <video className="freeform-preview-video nodrag" controls src={video} preload="metadata" width="100%" />}
      {typeof data.prompt === 'string' && <Text className="freeform-preview-prompt nowheel nodrag" size="sm"
        style={{ maxHeight: 180, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{data.prompt}</Text>}
      <Handle type="source" position={Position.Right} />
    </Stack>
  )
}

const previewTypes = { preview: PreviewNode }

/** 关联成片任务时在画布顶栏持续展示的状态文案。 */
const TASK_LABELS: Record<CanvasTask['status'], string> = {
  RUNNING: '成片任务执行中',
  SUCCESS: '成片任务已完成',
  FAILED: '成片任务失败',
  UNKNOWN: '成片任务待核对',
  CANCELLED: '任务已取消',
}

/** 关联成片任务时在画布顶栏持续展示的状态颜色。 */
const TASK_COLORS: Record<CanvasTask['status'], string> = {
  RUNNING: 'yellow',
  SUCCESS: 'green',
  FAILED: 'red',
  UNKNOWN: 'gray',
  CANCELLED: 'gray',
}

/** 画布顶栏的任务标识：普通自由画布不显示，关联后台成片任务的画布始终显示状态。 */
function CanvasTaskBadge({ task, readOnly = false }: { task: CanvasTask; readOnly?: boolean }): JSX.Element {
  return (
    <Badge
      className={`freeform-canvas-task-badge freeform-canvas-task-badge--${task.status.toLowerCase()}`}
      color={TASK_COLORS[task.status]}
      variant="light"
      size="sm"
      radius="sm"
      title={task.runId}
    >
      {$(TASK_LABELS[task.status])}{readOnly ? ` · ${$('只读')}` : ''}
    </Badge>
  )
}

/** 只轮询正在执行的画布。可编辑后立即停止拉取，保护编辑器中的未保存内容。 */
function CloudEntry({ runId, canvasId }: { runId: string | null; canvasId: string | null }): JSX.Element {
  const isAdmin = usePromptEditorAdmin()
  const [canvas, setCanvas] = useState<CloudCanvas>()
  const [error, setError] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const saveGuard = useRef<(() => boolean) | null>(null)
  const [attempt, setAttempt] = useState(0)
  // 保持回调引用稳定，避免无关渲染导致编辑器重新装载并清空本地修改。
  const reloadCanvas = useCallback(() => setAttempt(value => value + 1), [])
  // 只读画布关联成片任务时居中提示一次，避免用户把预览壳误认为编辑器故障
  const [readOnlyNoticeOpen, setReadOnlyNoticeOpen] = useState(false)
  const readOnlyNotified = useRef<string | null>(null)
  const embeddedInHost = isInHostIframe()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    setError('')
    const refresh = async (key: string | null) => {
      try {
        const id = runId !== null && key === null ? await resolveRunCanvas(runId, signal) : key
        if (id === null || signal.aborted) return
        const bridge = window.lensFreeCanvas
        const before = bridge?.current()
        const result = await getCanvas(id, signal)
        if (signal.aborted) return
        if (runId !== null) window.history.replaceState(window.history.state, '', canvasHref(id))
        // 用户可能在请求期间完成一次保存，即使此时已不脏，也不允许旧响应覆盖新版本。
        if (saveGuard.current?.() || (bridge && (bridge !== window.lensFreeCanvas || !before ||
            bridge.current()?.freeCanvasVersion !== before.freeCanvasVersion || result.version < before.freeCanvasVersion))) {
          setError($('画布有未保存的修改，已暂停刷新。请先保存或在新标签页查看最新画布。'))
          return
        }
        setCanvas(result)
        // 只读画布在执行中继续轮询等待归属人任务结束后解锁；纯 readOnlyView 无需轮询。
        if (!result.editable && (!result.readOnlyView || result.task?.status === 'RUNNING')) {
          timer = window.setTimeout(() => refresh(id), 5000)
        }
      } catch (reason) {
        if (!signal.aborted) setError(reason instanceof Error ? reason.message : $('无法读取画布'))
      }
    }
    void refresh(runId === null ? canvasId : null)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [runId, canvasId, attempt])
  // 成片任务执行中首次加载只读画布时弹出说明；轮询刷新不重复弹窗，任务结束后随只读分支一起卸载
  useEffect(() => {
    if (!canvas || canvas.editable || canvas.readOnlyView || canvas.task?.status !== 'RUNNING') {
      setReadOnlyNoticeOpen(false)
      return
    }
    if (readOnlyNotified.current === canvas.canvasId) return
    readOnlyNotified.current = canvas.canvasId
    setReadOnlyNoticeOpen(true)
  }, [canvas])
  const openHistory = () => setHistoryOpen(true)
  const flow = canvas?.flow
  return <>
    {isAdmin && canvas?.task && historyOpen && <SessionDrawer key={canvas.task.runId} runId={canvas.task.runId}
      readOnlyView={canvas.readOnlyView}
      onClose={() => setHistoryOpen(false)} hasChanges={() => !!saveGuard.current?.()}
      onChanged={() => {
        readOnlyNotified.current = canvas.canvasId
        setAttempt(value => value + 1)
      }} />}
    {canvas?.editable && !canvas.readOnlyView ? <CanvasEditor key={canvas.canvasId} cloud={canvas} saveGuard={saveGuard}
      onHistory={openHistory} refreshError={error} onRetry={reloadCanvas} /> : (
    <div className="freeform-canvas-app">
      <Group className="freeform-canvas-topbar" p="xs" justify="space-between" h={56}>
        <Group className="freeform-canvas-topbar-left" gap="xs" wrap="nowrap">
          {embeddedInHost && <CanvasReturnListButton className="freeform-canvas-return-list" />}
          <Text className="freeform-preview-title" fw={600}>{canvas?.name}</Text>
          {canvas?.task && <CanvasTaskBadge task={canvas.task} readOnly />}
          {!canvas?.task && flow && <Text className="freeform-preview-title" fw={600}>{$('只读')}</Text>}
        </Group>
        <Group className="freeform-preview-actions" gap="xs" wrap="nowrap">
          {isAdmin && canvas?.task && <SessionButton onClick={openHistory} />}
          {isAdmin && canvas?.task && <FreeformTaskParams task={canvas.task} />}
          <Button className="freeform-preview-back" component="a" href={canvasHref()} variant="light" size="xs">{$('本地草稿')}</Button>
        </Group>
      </Group>
      <div className="freeform-canvas-body" style={{ height: 'calc(100vh - 56px)' }}>
        {flow && !error ? <ReactFlow className="freeform-preview" nodeTypes={previewTypes}
          nodes={flow.nodes.map(({ id, position, data, parentId }) => ({ id, position, data, parentId, type: 'preview' }))}
          edges={flow.edges.map(({ id, source, target }) => ({ id, source, target }))}
          fitView={flow.nodes.length > 0} fitViewOptions={{ padding: 0.16, maxZoom: 1.25 }}
          nodesDraggable={false} nodesConnectable={false}
          elementsSelectable={false} edgesReconnectable={false} deleteKeyCode={null} disableKeyboardA11y>
          <Controls showInteractive={false} />
        </ReactFlow> : <Center className="freeform-preview-state" h="100%">
          {error ? <Alert className="freeform-preview-error" color="red" title={$('无法进入自由画布')}>
            {error}
            <Button className="freeform-preview-retry" variant="subtle" onClick={() => setAttempt(value => value + 1)}>{$('重试')}</Button>
          </Alert> : <Loader className="freeform-preview-loader" />}
        </Center>}
      </div>
      <Modal
        className="freeform-canvas-readonly-modal"
        title={$('成片任务执行中，画布暂时只读')}
        opened={readOnlyNoticeOpen && !historyOpen}
        onClose={() => setReadOnlyNoticeOpen(false)}
        centered
        size="sm"
        closeOnClickOutside={false}
      >
        <Stack className="freeform-canvas-readonly-notice" gap="sm">
          <Text className="freeform-canvas-readonly-detail" size="sm">
            {$('这张画布关联的成片任务还没有结束，当前只能查看，不能编辑。任务完成后会自动进入编辑器，无需手动刷新。')}
          </Text>
          <Group className="freeform-canvas-readonly-actions" justify="flex-end" mt={4}>
            <Button
              className="freeform-canvas-readonly-confirm"
              size="xs"
              onClick={() => setReadOnlyNoticeOpen(false)}
            >
              {$('我知道了')}
            </Button>
          </Group>
        </Stack>
      </Modal>
    </div>
    )}
  </>
}

/** 云端与本地共用原编辑器，两个存储路径互斥。 */
function CanvasEditor({ cloud, saveGuard, onHistory, refreshError, onRetry }: {
  cloud?: CloudCanvas; saveGuard?: React.MutableRefObject<(() => boolean) | null>; onHistory?: () => void
  refreshError?: string; onRetry?: () => void
}): JSX.Element {
  const isAdmin = usePromptEditorAdmin()
  const freeformSplit = useFreeformSplit()
  const canvasId = freeCanvasTaskId(cloud?.canvasId)
  const [taskTarget, setTaskTarget] = useState<TaskResultTarget | null>(null)
  const openTaskResult = useCallback((nodeId: string) => {
    const data = useRFStore.getState().nodes.find(node => node.id === nodeId)?.data
    setTaskTarget({
      nodeId, kind: 'canvas', title: String(data?.label || data?.title || $('画布节点')), dramaId: '',
      canvasFlowId: canvasId ?? undefined, canvasNodeAssetId: freeCanvasTaskId(data?.canvasNodeAssetId) ?? undefined,
    })
  }, [canvasId])
  const addNode = useRFStore((state) => state.addNode)
  const load = useRFStore((state) => state.load)
  const clearSelection = useRFStore((state) => state.clearSelection)
  // 嵌入 Lens 画布页时由宿主侧栏导航，隐藏画布内部的「返回短剧」入口
  const embeddedInHost = isInHostIframe()
  const canvasApiRef = useRef<CanvasHandle | null>(null)
  const [viewerId, setViewerId] = useState<string | null>(null)
  const [authError, setAuthError] = useState('')
  const [authRetryTick, setAuthRetryTick] = useState(0)
  const [draftError, setDraftError] = useState('')

  /** 读取当前 Lens 用户：失败显式提示，不创建匿名共享草稿 */
  useEffect(() => {
    if (cloud) return
    let cancelled = false
    setAuthError('')
    getLensCurrentUserId()
      .then((userId) => {
        if (!cancelled) setViewerId(userId)
      })
      .catch((error: unknown) => {
        if (!cancelled) setAuthError(error instanceof Error ? error.message : String(error))
      })
    return () => {
      cancelled = true
    }
  }, [authRetryTick, cloud])

  /** 载入当前用户的本地草稿；订阅节点/连线变化并防抖保存，卸载/离页时立即落盘 */
  useEffect(() => {
    if (cloud || !viewerId) return
    const draftKey = buildFreeformDraftKey(viewerId)
    const restored = restoreFromLocalStorage(draftKey)
    load(restored ? { nodes: restored.nodes, edges: restored.edges } : { nodes: [], edges: [] })
    // 恢复出的节点可能带上次的选中态；清掉，避免工具栏误弹
    clearSelection()

    // 等 Canvas 完成挂载后 fitView，保证恢复出的节点位于可视区
    const fitTimer = window.setTimeout(() => {
      canvasApiRef.current?.fitView()
    }, 120)

    let saveTimer: number | null = null
    const saveDraft = (): void => {
      try {
        persistToLocalStorage(draftKey)
        setDraftError('')
      } catch (error: unknown) {
        setDraftError(error instanceof Error ? error.message : String(error))
      }
    }
    const unsubscribe = useRFStore.subscribe((state, prevState) => {
      if (state.nodes === prevState.nodes && state.edges === prevState.edges) return
      // 新节点落地（添加节点 / 转剧本 / 拆分镜 / 粘贴）后退出聚焦并适合屏幕，避免新节点在视口外
      // 或因双击编辑进入聚焦子图后被过滤看不到。
      if (state.nodes.length > prevState.nodes.length) {
        useUIStore.getState().clearFocusedSubgraph()
        window.setTimeout(() => {
          canvasApiRef.current?.fitView()
        }, 100)
      }
      if (saveTimer !== null) window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(() => {
        saveTimer = null
        saveDraft()
      }, DRAFT_SAVE_DEBOUNCE_MS)
    })
    const handlePageHide = (): void => {
      saveDraft()
    }
    window.addEventListener('pagehide', handlePageHide)
    return () => {
      window.clearTimeout(fitTimer)
      if (saveTimer !== null) window.clearTimeout(saveTimer)
      unsubscribe()
      window.removeEventListener('pagehide', handlePageHide)
      saveDraft()
    }
  }, [cloud, viewerId, load, clearSelection])

  /** 返回短剧：嵌入态由宿主侧栏返回（按钮不显示）；从 Lens 新开的标签页优先关闭；直接访问时回项目列表 */
  const handleBack = (): void => {
    if (embeddedInHost) return
    if (window.opener) {
      window.close()
      return
    }
    window.location.href = '/project/list'
  }

  if (!cloud && !viewerId && !authError) {
    return (
      <div className="freeform-canvas-app">
        <Center className="freeform-canvas-gate" style={{ minHeight: '100vh' }}>
          <Group className="freeform-canvas-gate-group" gap="xs">
            <Loader className="freeform-canvas-gate-loader" size="sm" />
            <Text className="freeform-canvas-gate-text" size="sm">{$('正在进入自由画布…')}</Text>
          </Group>
        </Center>
      </div>
    )
  }

  if (authError) {
    return (
      <div className="freeform-canvas-app">
        <Center className="freeform-canvas-gate" style={{ minHeight: '100vh' }}>
          <Stack className="freeform-canvas-gate-stack" align="center" gap="sm">
            <Alert className="freeform-canvas-auth-error" color="red" title={$('无法进入自由画布')}>
              {authError}
            </Alert>
            <Group className="freeform-canvas-gate-actions" gap="xs">
              <Button
                className="freeform-canvas-retry-button"
                size="xs"
                variant="light"
                onClick={() => setAuthRetryTick((tick) => tick + 1)}
              >
                {$('重试')}
              </Button>
              {!embeddedInHost && (
                <Button
                  className="freeform-canvas-back-button"
                  size="xs"
                  variant="subtle"
                  onClick={handleBack}
                >
                  {$('返回短剧')}
                </Button>
              )}
            </Group>
          </Stack>
        </Center>
      </div>
    )
  }

  const draftStatusText = draftError
    ? $t('草稿保存失败：{{error}}', { error: draftError })
    : $('本地草稿自动保存')

  return (
    <div className="freeform-canvas-app">
      <Group
        className="freeform-canvas-topbar"
        p={8}
        gap="xs"
        justify="space-between"
        wrap="nowrap"
        style={{ height: 56 }}
      >
        <Group className="freeform-canvas-topbar-left" gap="xs" wrap="nowrap">
          {embeddedInHost && <CanvasReturnListButton className="freeform-canvas-return-list" />}
          <Text className="freeform-canvas-title" size="sm" fw={600}>{$('自由画布')}</Text>
          {cloud?.task && <CanvasTaskBadge task={cloud.task} />}
          {cloud ? <CloudSave initial={cloud} editor={canvasApiRef} saveGuard={saveGuard} onRefresh={onRetry} /> : <>
          <CloudLibrary />
          <Text
            className="freeform-canvas-draft-status"
            size="xs"
            c={draftError ? 'red' : 'dimmed'}
          >
            {draftStatusText}
          </Text>
          </>}
          <Menu shadow="md" width={180} position="bottom-start" withinPortal>
            <Menu.Target>
              <Button
                className="freeform-canvas-add-button"
                size="xs"
                variant="light"
                leftSection={<IconPlus size={14} />}
              >
                {$('添加节点')}
              </Button>
            </Menu.Target>
            <Menu.Dropdown className="freeform-canvas-add-menu">
              {ADD_NODE_ITEMS.map(({ kind, label, Icon }) => (
                <Menu.Item
                  key={kind}
                  className="freeform-canvas-add-menu-item"
                  leftSection={<Icon size={14} />}
                  onClick={() => addNode('taskNode', undefined, { kind })}
                >
                  {$(label)}
                </Menu.Item>
              ))}
            </Menu.Dropdown>
          </Menu>
        </Group>
        <Group className="freeform-canvas-topbar-right" gap="xs" wrap="nowrap">
          {isAdmin && cloud?.task && onHistory && <SessionButton onClick={onHistory} />}
          {isAdmin && cloud?.task && <FreeformTaskParams task={cloud.task} />}
          {!embeddedInHost && (
            <Button
              className="freeform-canvas-back-button"
              size="xs"
              variant="light"
              leftSection={<IconArrowLeft size={14} />}
              onClick={handleBack}
            >
              {$('返回短剧')}
            </Button>
          )}
        </Group>
      </Group>
      <div className="freeform-canvas-body" style={{ position: 'relative', height: 'calc(100vh - 56px)' }}>
        {refreshError && <Alert className="freeform-refresh-error" pos="absolute" top={8} left={8} style={{ zIndex: 20 }} color="red">
          {refreshError}<Button className="freeform-refresh-retry" variant="subtle" onClick={onRetry}>{$('重试')}</Button>
        </Alert>}
        <FreeCanvasTaskScope.Provider value={canvasId}>
          <Canvas className="app-canvas" ref={canvasApiRef} freeformSplit={freeformSplit}
            onOpenTaskResult={canvasId ? openTaskResult : undefined} />
        </FreeCanvasTaskScope.Provider>
        {taskTarget && <TaskResultDrawer target={taskTarget} onAdoptResult={adoptFreeCanvasResult} opened onClose={() => setTaskTarget(null)} />}
      </div>
      <ParamModal />
      <PreviewModal />
      <ToastHost className="freeform-canvas-toast-host" />
    </div>
  )
}
