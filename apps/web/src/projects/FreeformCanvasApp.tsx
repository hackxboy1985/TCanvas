/**
 * 自由节点画布入口（不绑定 Lens 剧项目）。
 *
 * <p>从 Lens 左侧导航「画布」打开：/canvas/?free=1。画布只渲染自由节点编排，
 * 不加载剧/集/分镜等 Lens 项目数据；转剧本、拆分镜走 Lens 免剧接口
 * （/api/canvas/novelToScript、/api/canvas/splitShot），鉴权沿用同源 Admin-Token cookie。</p>
 *
 * <p>草稿仅保存在本机浏览器（localStorage，按 Lens userId 隔离），刷新/重开可恢复；
 * 不写 lens 业务表。生图/视频任务仍依赖项目画布的剧上下文，本入口不提供这些任务链路。</p>
 */
import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Center, Group, Loader, Menu, Stack, Text, Tooltip } from '@mantine/core'
import {
  IconArrowLeft,
  IconFileText,
  IconLayoutGrid,
  IconPhoto,
  IconPlus,
  IconVideo,
} from '@tabler/icons-react'
import Canvas, { type CanvasHandle } from '../canvas/Canvas'
import ParamModal from '../ui/ParamModal'
import PreviewModal from '../ui/PreviewModal'
import { ToastHost } from '../ui/toast'
import { useFreeformSplit } from './useFreeformSplit'
import { getLensCurrentUserId } from '../api/lens'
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
  const freeformSplit = useFreeformSplit()
  const addNode = useRFStore((state) => state.addNode)
  const load = useRFStore((state) => state.load)
  const clearSelection = useRFStore((state) => state.clearSelection)
  const canvasApiRef = useRef<CanvasHandle | null>(null)
  const [viewerId, setViewerId] = useState<string | null>(null)
  const [authError, setAuthError] = useState('')
  const [authRetryTick, setAuthRetryTick] = useState(0)
  const [draftError, setDraftError] = useState('')

  /** 读取当前 Lens 用户：失败显式提示，不创建匿名共享草稿 */
  useEffect(() => {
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
  }, [authRetryTick])

  /** 载入当前用户的本地草稿；订阅节点/连线变化并防抖保存，卸载/离页时立即落盘 */
  useEffect(() => {
    if (!viewerId) return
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
  }, [viewerId, load, clearSelection])

  /** 返回短剧：从 Lens 新开的标签页优先关闭；直接访问时回项目列表 */
  const handleBack = (): void => {
    if (window.opener) {
      window.close()
      return
    }
    window.location.href = '/project/list'
  }

  if (!viewerId && !authError) {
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
              <Button
                className="freeform-canvas-back-button"
                size="xs"
                variant="subtle"
                onClick={handleBack}
              >
                {$('返回短剧')}
              </Button>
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
          <Text className="freeform-canvas-title" size="sm" fw={600}>{$('自由画布')}</Text>
          <Tooltip
            className="freeform-canvas-scope-tooltip"
            label={$('不绑定剧项目；草稿仅保存在本机浏览器，生图/视频任务需在项目画布中执行')}
            position="bottom-start"
            withArrow
          >
            <Text
              className="freeform-canvas-draft-status"
              size="xs"
              c={draftError ? 'red' : 'dimmed'}
            >
              {draftStatusText}
            </Text>
          </Tooltip>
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
          <Button
            className="freeform-canvas-back-button"
            size="xs"
            variant="light"
            leftSection={<IconArrowLeft size={14} />}
            onClick={handleBack}
          >
            {$('返回短剧')}
          </Button>
        </Group>
      </Group>
      <div className="freeform-canvas-body" style={{ position: 'relative', height: 'calc(100vh - 56px)' }}>
        <Canvas className="app-canvas" ref={canvasApiRef} freeformSplit={freeformSplit} />
      </div>
      <ParamModal />
      <PreviewModal />
      <ToastHost className="freeform-canvas-toast-host" />
    </div>
  )
}
