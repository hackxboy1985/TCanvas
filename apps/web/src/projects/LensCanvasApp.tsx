/**
 * Lens 画布入口（lens 模式）
 *
 * - 读 URL query 参数：dramaId、episode
 * - 顶部选集下拉（调 lens 现有接口 listEpisodes）
 * - 数据加载：listStoryboards + getEpisodeAssets + getScriptContent → 投影节点（引用模式）
 * - 编排持久化：getFlow 恢复 / saveFlow 保存（debounce 3s + 切集自动保存）
 * - 复用画布核心 Canvas + store（拖拽/连线/子图/节点编辑框都是 tapCanvas 原生）
 * - 嵌入 Lens 画布页 iframe 时左上角显示「返回列表」回 Lens 画布首页，不显示画布内「返回分镜板」
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Edge, Node } from '@xyflow/react'
import { Button, Group, Switch, Text, LoadingOverlay, Alert, Modal, Progress, ActionIcon } from '@mantine/core'
import { IconBoxMultiple, IconLanguage, IconSettings, IconWand } from '@tabler/icons-react'
import Canvas from '../canvas/Canvas'
import PreviewModal from '../ui/PreviewModal'
import type { CanvasHandle } from '../canvas/Canvas'
import { useRFStore } from '../canvas/store'
import { useUIStore } from '../ui/uiStore'
import { buildShotRefsFromAssets } from '../canvas/nodes/LensShotNode'
import { ReferenceCategory, type ReferenceAsset } from '../canvas/nodes/lensShotReferences'
import {
  listEpisodes,
  listStoryboards,
  getEpisodeAssets,
  getScriptContent,
  getFlow,
  saveFlow,
  getStyleConfig,
  getCanvasEntryConfig,
  listReferenceAssets,
  type LensEpisodeBrief,
  type LensStoryboard,
  type LensAssetEnriched,
  type LensRole,
  type LensAssetImage,
  canViewTaskParams,
  lensErrorReason,
  type LensScriptContent,
} from '../api/lens'
import { preloadLensModelOptions } from '../config/useModelOptions'
import {
  collectLensProjectionNodeIds,
  dedupeLensEdges,
  isLensProjectionEdge,
  isLensProjectionNode,
  mergeLensFlowIntoStore,
} from './lensFlowMerge'
import { useLensScriptGeneration } from './useLensScriptGeneration'
import { useFreeformSplit } from './useFreeformSplit'
import AiChatDialog from '../ui/chat/AiChatDialog'
import { getLensCanvasFlowId, readCanvasNodeAssetId, setLensCanvasFlowId } from '../canvas/utils/canvasNodeAssetId'
import { CANVAS_ADOPT_TARGET_ID, TaskResultDrawer, type TaskResultAdoptedPayload, type TaskResultTarget } from '../canvas/components/TaskResultDrawer'
import { toast } from '../ui/toast'
import { AssetLibraryModal } from './AssetLibraryModal'
import { CanvasConfigModal } from './CanvasConfigModal'
import { CanvasConfirmDialogHost, confirmCanvasAction } from '../canvas/components/CanvasConfirmDialog'
import { CanvasSplitParamsDialogHost } from '../canvas/components/CanvasSplitParamsDialog'
import { runNodeRemote } from '../runner/remoteRunner'
import { LENS_ASSET_MEDIA_HEIGHT, LENS_ASSET_NODE_WIDTH } from './lensCanvasNodeLayout'
import { IMAGE_NODE_DEFAULT_HEIGHT, IMAGE_NODE_DEFAULT_WIDTH } from '../canvas/utils/constants'
import { LensEpisodeSelect } from './LensEpisodeSelect'
import { isInHostIframe } from '../utils/iframeHost'
import CanvasReturnListButton from './CanvasReturnListButton'

import { $, $t, getCurrentLanguage, setLanguage } from '../canvas/i18n'
/** 读取 URL query 参数 */
function readQueryParams(): { dramaId: string; episode: number } {
  const params = new URLSearchParams(window.location.search)
  const dramaId = String(params.get('dramaId') || '').trim()
  const episodeRaw = Number(params.get('episode') || 1)
  const episode = Number.isFinite(episodeRaw) && episodeRaw > 0 ? Math.trunc(episodeRaw) : 1
  return { dramaId, episode }
}

/**
 * 把当前集数同步回浏览器地址栏的 episode 参数（replaceState，不产生历史记录）。
 *
 * <p>为什么必须同步：页面内的集数只是 React state，而「刷新后初始化」与「任务提交/轮询」
 * （{@code runner/remoteRunner.ts}、{@code canvas/nodes/TaskNode.tsx} 均从 URL 读 episode）
 * 都以 URL 为准。不同步会出现两个问题：
 * 1. 切到第2集后刷新，URL 还是 episode=1，画面退回第1集；
 * 2. 切集后提交的任务仍按第1集落 task_queue，任务归属到错误的集。
 *
 * @param episode 当前集数（正整数）
 */
function syncEpisodeToUrl(episode: number): void {
  const url = new URL(window.location.href)
  const next = String(episode)
  if (url.searchParams.get('episode') === next) return
  url.searchParams.set('episode', next)
  window.history.replaceState(null, '', url.toString())
}

/** 资产投影节点前缀 → assetCategory（1=角色、2=场景、3=道具，与 Lens 资产分类一致） */
const ASSET_NODE_CATEGORY_BY_PREFIX: Record<string, number> = { role: 1, scene: 2, prop: 3 }

/** 读取节点当前资产图 URL：imageUrl / threeImg / imageResults[].url；空串表示没有图 */
function readAssetNodeImageUrl(data: unknown): string {
  if (!data || typeof data !== 'object') return ''
  const record = data as Record<string, unknown>
  for (const key of ['imageUrl', 'threeImg'] as const) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  const imageResults = Array.isArray(record.imageResults) ? record.imageResults : []
  for (const item of imageResults) {
    if (!item || typeof item !== 'object') continue
    const url = (item as Record<string, unknown>).url
    if (typeof url === 'string' && url.trim()) return url.trim()
  }
  return ''
}

/** 批量生成用的资产节点摘要 */
interface LensAssetBatchNode {
  /** 节点 ID（role-<id> / scene-<id> / prop-<id>） */
  id: string
  /** 资产分类：1=角色 2=场景 3=道具 */
  category: number
  /** 业务资产 ID */
  entityId: string
  /** 节点展示名（汇总失败原因用） */
  label: string
}

/** 识别画布中的资产投影节点（role-${id} / scene-${id} / prop-${id}），其余节点返回 null */
function readAssetBatchNode(node: Node): LensAssetBatchNode | null {
  const match = /^(role|scene|prop)-(.+)$/.exec(node.id)
  if (!match) return null
  const prefix = match[1]
  const entityId = match[2].trim()
  if (!entityId) return null
  const data = (node.data || {}) as Record<string, unknown>
  const category = Number(data.assetCategory ?? ASSET_NODE_CATEGORY_BY_PREFIX[prefix])
  if (category !== 1 && category !== 2 && category !== 3) return null
  const label = String(data.label || data.title || entityId).trim() || entityId
  return { id: node.id, category, entityId, label }
}

/** 资产类别前缀（父节点 ID 拼装用） */
function readAssetNodePrefix(category: number): string {
  return category === 1 ? 'role' : category === 2 ? 'scene' : 'prop'
}


/**
 * 默认投影布局版本：布局规则变化时 +1。
 * 恢复 flow 时若版本不一致，节点位置改用最新投影布局（用户手动拖过的位置随布局版本重置）。
 *
 * v5：资产布局改为「父级 + 其子级（分身/子场景）成组」排列，子级排在父级下一排/下一列，
 *     旧版本 flow 的资产位置不再适用，需按新布局重投影。
 */
const LAYOUT_VERSION = 5

/**
 * 图片类节点统一尺寸：加载时把未手动缩放过的图片节点归一为资产节点尺寸（384×250）。
 *
 * <p>历史 flow 里自由节点默认 120×210、衍生节点继承旧尺寸，仅修改新建默认值无法修正
 * 已存在的节点，因此恢复编排时统一校正；用户手动拖拽过尺寸的节点带 nodeSizeManual
 * 标记，保持原样不动。
 */
function normalizeImageNodeSize(nodes: Node[]): Node[] {
  return nodes.map((node) => {
    if (node.type !== 'taskNode') return node
    const data = (node.data || {}) as Record<string, unknown>
    const kind = String(data.kind || '')
    if (kind !== 'image' && kind !== 'imageEdit') return node
    if (data.nodeSizeManual === true) return node
    if (
      Number(data.nodeWidth) === IMAGE_NODE_DEFAULT_WIDTH
      && Number(data.nodeHeight) === IMAGE_NODE_DEFAULT_HEIGHT
    ) return node
    return { ...node, data: { ...data, nodeWidth: IMAGE_NODE_DEFAULT_WIDTH, nodeHeight: IMAGE_NODE_DEFAULT_HEIGHT } }
  })
}

/** 预加载分镜媒体宽高比：图片用 Image，视频用隐藏 video 的 metadata；失败/无媒体返回 null */
async function loadShotAspects(storyboards: LensStoryboard[]): Promise<Map<string, number | null>> {
  const aspects = new Map<string, number | null>()
  const jobs = storyboards.map((shot) => {
    const url = String(shot.selectedImageUrl ?? '').trim()
    if (!url) {
      aspects.set(String(shot.id), null)
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      const done = () => resolve()
      const timer = window.setTimeout(() => {
        // 超时：媒体存在但比例未知 → 保守高度（-1）
        aspects.set(String(shot.id), -1)
        done()
      }, 3000)
      if (shot.selectFileType === 1) {
        // 视频：隐藏 video（挂到 DOM 确保 loadedmetadata 触发）读 metadata
        const v = document.createElement('video')
        v.preload = 'metadata'
        v.muted = true
        v.style.display = 'none'
        document.body.appendChild(v)
        const cleanup = () => { document.body.removeChild(v) }
        v.onloadedmetadata = () => {
          window.clearTimeout(timer)
          aspects.set(String(shot.id), v.videoWidth > 0 && v.videoHeight > 0 ? v.videoWidth / v.videoHeight : -1)
          cleanup()
          done()
        }
        v.onerror = () => {
          window.clearTimeout(timer)
          aspects.set(String(shot.id), -1)
          cleanup()
          done()
        }
        v.src = url
      } else {
        // 图片
        const img = new Image()
        img.onload = () => {
          window.clearTimeout(timer)
          aspects.set(String(shot.id), img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : -1)
          done()
        }
        img.onerror = () => {
          window.clearTimeout(timer)
          aspects.set(String(shot.id), -1)
          done()
        }
        img.src = url
      }
    })
  })
  await Promise.all(jobs)
  return aspects
}

/** 整理布局常量 */
const ARRANGE_START = 40
const ARRANGE_GAP = 40
const ARRANGE_SECTION_GAP = 120

/**
 * 新增子造型/子场景相对父级的横向步长。
 *
 * <p>与 {@link projectLensNodes} 内部 CHILD_GAP_X 取同值（420 = 资产节点宽 384 + 36 间距），
 * 保证「右键添加的子资产」与「投影出来的子资产」横向排布节奏一致。
 */
const CHILD_NODE_GAP_X = 420

/**
 * 投影资产节点（角色/场景/道具）的尺寸见 ./lensCanvasNodeLayout。
 *
 * `data.nodeHeight` 的语义是**图片内容高度**：TaskNode 会把它同时用于图片容器高度，
 * 且渲染标题栏（投影节点恒定渲染，展示角色名 + 类型标签）时外壳由内容自然撑开，
 * 实际总高 = 图片高度 + 标题栏高度。因此只传图片高度，不能把标题栏再算进来，
 * 否则图片容器与外壳各算一次标题栏、会导致底部溢出组框。
 */

/**
 * 顶部栏占位高度（仅用于估算节点总高与行距）。
 * 投影节点以 showMeta/showIcon/showStatus=false 渲染 TaskNodeHeader 紧凑模式，
 * 只显示「角色名 + 类型标签」两行文字（无图标）：标题 ~17 + 副标题 ~14 + marginBottom 12 ≈ 43，取 44。
 */
const LENS_ASSET_HEADER_HEIGHT = 44
/** 节点实际总高（图片区 + 顶部栏），用于行距估算 */
const LENS_ASSET_NODE_HEIGHT = LENS_ASSET_MEDIA_HEIGHT + LENS_ASSET_HEADER_HEIGHT

/**
 * 父子分组（分身/子场景）组框顶部的可拖拽带高度。
 *
 * 子节点在组内固定不可拖拽，若其标题栏紧贴组框顶部，用户会把子节点标题误认成组框标题
 * 并尝试拖动，却命中子节点而拖不动。因此在组框顶部留出该高度的空白，使组框顶部始终可拖。
 */
const CHILD_GROUP_DRAG_BAND = 40

/** 节点布局尺寸（优先 React Flow 测量值） */
function arrangeNodeSize(n: Node): { w: number; h: number } {
  return {
    w: Number(n.measured?.width ?? n.width ?? 400),
    h: Number(n.measured?.height ?? n.height ?? 300),
  }
}

/** lens 剧本/台本文本节点 */
function isLensScriptNode(n: Node): boolean {
  return n.type === 'taskNode'
    && String((n.data as { kind?: string })?.kind) === 'text'
    && (n.data as { source?: string })?.source === 'lens_projection'
}

/**
 * lens 资产节点（角色/场景/道具，带 assetCategory）。
 *
 * <p>只认 1/2/3：assetCategory=4 是「站位参考图」（视频抽帧等），
 * 它不属于 Lens 资产表投影节点，不能被排进资产列或参与资产统计。</p>
 */
function isLensAssetNode(n: Node): boolean {
  if (n.type !== 'taskNode') return false
  const category = (n.data as { assetCategory?: unknown })?.assetCategory
  if (typeof category !== 'number') return false
  return category === 1 || category === 2 || category === 3
}

// isLensProjectionNode 已抽到 ./lensFlowMerge（与 reload 合并纯函数共用同一判定，避免前后端口径漂移）。

/**
 * 投影节点存入 flow 时保留的编排字段白名单。
 *
 * 业务字段（prompt/imageUrl/scriptContent/selectedImageUrl/refs/roleName 等）
 * 一律不存：它们由 lens 接口在每次打开画布时重新投影覆盖，存入 flow 既冗余，
 * 又会在实体被删除/重新拆分后变成污染源。
 *
 * roleCardId 必须保留：投影不产生该字段，重开画布时不会被投影覆盖，
 * 而 resolveSemanticNodeAnchorBindings 会由它重建 anchorBindings 的 refId
 * （见 buildLegacyCharacterAnchorBindings）。若剔除，用户手动绑定的角色卡会丢失。
 *
 * anchorBindings 不保留：它由投影在每次打开画布时重建，且其 imageUrl/entityId/label
 * 与 data 顶层字段重复。手动绑卡信息改由 roleCardId 承载，可跨会话保留。
 *
 * model 必须保留：分镜节点用户手动选择的生视频模型是节点级编排配置，
 * lens 业务表没有该字段（投影重建不出来），必须随 flow 持久化，
 * 否则刷新/重开画布后用户选择会丢失并回退到剧配置 autoGenerateModel。
 *
 * textBackgroundColor 必须保留：文本节点（剧本/台本/文本）的背景色是节点级展示配置，
 * lens 业务表没有该字段，投影文本节点重开画布时会被重建覆盖，必须随 flow 持久化。
 */
const PROJECTION_KEPT_DATA_KEYS = [
  'kind',
  'label',
  'entityId',
  'sourceProjectId',
  'source',
  'showRefs',
  'hidden',
  'assetCategory',
  'lensTypeLabel',
  'nodeWidth',
  'nodeHeight',
  // 用户手动拖拽过的尺寸标记：重开画布时据此跳过“图片节点统一尺寸”的归一化
  'nodeSizeManual',
  'roleCardId',
  // 分镜节点用户手动选择的生视频模型：节点级编排配置，lens 业务表没有该字段，必须随 flow 持久化
  'model',
  // 文本节点背景色：节点级展示配置，lens 业务表没有该字段，投影文本节点重开画布会丢，必须随 flow 持久化
  'textBackgroundColor',
] as const

/**
 * 运行期状态字段：每次运行/轮询都会变化，不属于编排数据，一律不写入 flow。
 *
 * - progress/canceled/runToken/logs：纯运行期，刷新后无意义
 * - status/lastError：默认也不写；但自由节点的**终态**（成功/失败/取消）会单独持久化，
 *   原因见 {@link PERSISTED_TERMINAL_STATUSES}：自由节点没有业务表可重建状态，不持久化的话
 *   刷新后失败原因会丢、恢复轮询还会把已结束的任务再查一遍。
 */
const RUNTIME_ONLY_DATA_KEYS = [
  'status',
  'progress',
  'canceled',
  'lastError',
  'runToken',
  'logs',
] as const

/**
 * 自由节点需要持久化到 flow 的终态状态。
 *
 * <p>投影节点（角色/场景/道具/分镜）的状态由 lens 业务表重建，不在此列；
 * 自由节点（含衍生出的图片编辑节点）没有业务记录，终态不落库就无法在刷新后恢复。
 */
const PERSISTED_TERMINAL_STATUSES = new Set(['success', 'error', 'canceled'])

/** 剔除运行期状态字段（返回新对象，不修改入参） */
function stripRuntimeFields(data: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...data }
  for (const key of RUNTIME_ONLY_DATA_KEYS) {
    delete cleaned[key]
  }
  return cleaned
}

/**
 * 序列化单个节点：投影节点只留编排字段，自由节点保留任务参数但统一清洗运行期状态。
 *
 * 投影节点走「白名单保留」，因此即使节点是从旧 flow（改动前保存、含 anchorBindings
 * 等冗余字段）加载进来的，再次保存时也会被清除，无需数据迁移即可自愈。
 */
function serializeNodeForFlow(n: Node): Node {
  const base = {
    id: n.id,
    type: n.type,
    position: n.position,
    ...(n.parentId ? { parentId: n.parentId } : {}),
    ...(typeof n.width === 'number' ? { width: n.width } : {}),
    ...(typeof n.height === 'number' ? { height: n.height } : {}),
    ...(typeof n.draggable === 'boolean' ? { draggable: n.draggable } : {}),
  }
  const data = (n.data || {}) as Record<string, unknown>
  if (isLensProjectionNode(n)) {
    const kept: Record<string, unknown> = {}
    for (const key of PROJECTION_KEPT_DATA_KEYS) {
      if (key in data) kept[key] = data[key]
    }
    return { ...base, data: kept } as Node
  }
  // 自由节点：保留任务参数（taskId/模型/prompt 等），仅清洗运行期状态
  const cleaned = stripRuntimeFields(data)
  const terminalStatus = String(data.status ?? '').trim()
  if (PERSISTED_TERMINAL_STATUSES.has(terminalStatus)) {
    // 自由节点没有业务表可重建任务终态：失败/取消后必须把状态与原因落库，
    // 否则刷新后既看不到失败原因，恢复轮询还会把已结束的任务重新查一遍。
    cleaned.status = terminalStatus
    const lastError = typeof data.lastError === 'string' ? data.lastError.trim() : ''
    if (lastError) cleaned.lastError = lastError
  }
  return { ...base, data: cleaned } as Node
}

/** 序列化整张画布：供 flow 持久化使用，剔除可从 lens 接口重新投影的业务字段 */
function serializeNodesForFlow(nodes: Node[]): Node[] {
  return nodes.map(serializeNodeForFlow)
}

/**
 * 接口层失败（不是任务失败）的提示前缀。
 *
 * <p>这类消息由 lens API 层在「请求未到达 / 响应非 JSON」时抛出，任务本身可能早已成功
 * （实测出现过「接口 Failed to fetch，任务其实已 SUCCESS」）。历史版本曾把这类异常误判成
 * 任务终态失败并写进 flow，导致节点永远不再查询。加载时把它们复活，让接续查询继续跑。
 */
const INTERFACE_ERROR_HINTS = ['lens 接口请求失败', 'lens 接口返回非 JSON'] as const

/**
 * 复活被「接口层失败」误判成终态的节点（仅自由节点）。
 *
 * <p>只清 status/lastError，不碰任务 ID 与结果：清掉后恢复轮询会按 imageTaskId/videoTaskId
 * 重新接续，任务若已成功就能把结果补回来。
 */
function reviveInterfaceErrorNodes(nodes: Node[]): Node[] {
  return nodes.map((n) => {
    if (isLensProjectionNode(n)) return n
    const data = (n.data || {}) as Record<string, unknown>
    if (String(data.status ?? '').trim() !== 'error') return n
    const lastError = typeof data.lastError === 'string' ? data.lastError : ''
    if (!INTERFACE_ERROR_HINTS.some((hint) => lastError.includes(hint))) return n
    const cleared = { ...data }
    delete cleared.status
    delete cleared.lastError
    return { ...n, data: cleared } as Node
  })
}

/** 分镜组基准位置：垂直→图片右侧、水平→剧本列右侧且在图片下方（与组关闭时的分镜区域一致） */
function computeShotAreaOrigin(nodes: Node[], direction: 'column' | 'flow'): { x: number; y: number } {
  const scripts = nodes.filter(isLensScriptNode)
  const assets = nodes.filter(isLensAssetNode)
  let scriptsRight = 0
  scripts.forEach((n) => { scriptsRight = Math.max(scriptsRight, n.position.x + arrangeNodeSize(n).w) })
  const contentX = scripts.length > 0 ? scriptsRight + ARRANGE_SECTION_GAP : ARRANGE_START
  if (direction === 'column') {
    let assetsRight = contentX - ARRANGE_SECTION_GAP
    let maxAssetWidth = 0
    assets.forEach((n) => {
      const size = arrangeNodeSize(n)
      assetsRight = Math.max(assetsRight, n.position.x + size.w)
      maxAssetWidth = Math.max(maxAssetWidth, size.w)
    })
    // 垂直排列：分镜与图片之间空出一个图片宽度
    const gapByImage = maxAssetWidth || 480
    return { x: assetsRight + gapByImage + ARRANGE_SECTION_GAP, y: ARRANGE_START }
  }
  let assetsBottom = ARRANGE_START
  let maxAssetWidth = 0
  assets.forEach((n) => {
    const size = arrangeNodeSize(n)
    assetsBottom = Math.max(assetsBottom, n.position.y + size.h)
    maxAssetWidth = Math.max(maxAssetWidth, size.w)
  })
  // 水平排列：分镜与图片之间同样空出一个图片宽度（上下方向）
  const gapByImage = maxAssetWidth || 480
  return { x: contentX, y: assetsBottom + gapByImage + ARRANGE_SECTION_GAP }
}

/** 预估单个分镜节点高度（媒体按 800 宽/竖屏 720 高 + 顶部栏 + 引用行） */
function estimateShotNodeHeight(mediaAspect: number | null, showRefs: boolean): number {
  const HEADER = 30
  const REFS = showRefs ? 38 : 0
  let mediaHeight = 450
  if (mediaAspect === -1) {
    // 有媒体但比例未知：保守按竖屏最大高度 720，避免预估过矮导致节点叠加
    mediaHeight = 720
  } else if (mediaAspect && mediaAspect > 0) {
    mediaHeight = mediaAspect >= 1 ? Math.round(800 / mediaAspect) : Math.min(720, Math.round(800 / mediaAspect))
  }
  return mediaHeight + HEADER + REFS
}

/** 把 lens 数据投影成 React Flow 节点与引用连线（引用模式：节点只存 entityId，展示字段为投影快照） */
function buildCanvasNodes(input: {
  storyboards: LensStoryboard[]
  assets: LensAssetEnriched[]
  script: LensScriptContent
  dramaId: string
  /** 分镜 id → 预估媒体宽高比（用于纵向布局按上一节点高度累计，防叠加） */
  shotAspects?: Map<string, number | null>
  /** 是否显示引用行（影响节点高度） */
  showRefs?: boolean
}): { nodes: Node[]; edges: Edge[] } {
  const { storyboards, assets, script, dramaId, shotAspects, showRefs } = input
  const nodes: Node[] = []
  const edges: Edge[] = []
  // 资产节点 id 映射：category:id → 画布节点 id（分镜引用连线用）
  const assetNodeIdByKey = new Map<string, string>()
  const addNode = (id: string, kind: string, label: string, position: { x: number; y: number }, data: Record<string, unknown>, type: string = 'taskNode') => {
    nodes.push({
      id,
      type,
      position,
      data: { kind, label, entityId: id, sourceProjectId: dramaId, ...data },
    })
  }
  const rememberAssetNode = (category: number, assetId: string, nodeId: string) => {
    if (category && assetId) assetNodeIdByKey.set(`${category}:${assetId}`, nodeId)
  }

  // 1. 资产节点（角色/场景/道具），从 assetsByEpisode 去重 assetId
  // 默认布局：第 1 列角色；第 2 列场景（在前）+ 道具（在后），首个场景与首个角色同高
  const COL1_X = 40
  const COL2_X = 460
  const START_Y = 40
  // 行距必须不小于节点总高（含顶部栏），否则父子两排会重叠
  const ROW_GAP = LENS_ASSET_NODE_HEIGHT + 30
  const seenAssets = new Set<string>()
  const pickAssets = (category: number): LensAssetEnriched[] => {
    const out: LensAssetEnriched[] = []
    for (const asset of assets) {
      // 接口的 assetCategory 偶有字符串形态（"3"），严格 !== 比较会把整类资产漏掉，
      // 这里统一转成数字再比对，避免道具/场景凭空消失。
      const categoryOfAsset = Number(asset.assetCategory)
      if (!Number.isFinite(categoryOfAsset) || categoryOfAsset !== category) continue
      const assetKey = `${category}:${asset.assetId || asset.roleId || ''}`
      if (seenAssets.has(assetKey)) continue
      seenAssets.add(assetKey)
      out.push(asset)
    }
    return out
  }
  const roleAssets = pickAssets(1)
  const sceneAssets = pickAssets(2)
  const propAssets = pickAssets(3)

  /**
   * 按「父级 → 其子级列表」拆分资产，用于父子分组与派生连线。
   *
   * 子级判定：parentId 非空，且该父级也在本次投影结果中（父级需被分镜引用过才会出现）。
   * 父级缺失的子级（父级未被任何分镜引用）不编组、不连线，避免连到不存在的节点。
   */
  const splitParentChild = (list: LensAssetEnriched[], idOf: (a: LensAssetEnriched) => string) => {
    const byId = new Map<string, LensAssetEnriched>()
    for (const asset of list) {
      const id = idOf(asset)
      if (id) byId.set(id, asset)
    }
    const childrenByParent = new Map<string, LensAssetEnriched[]>()
    const roots: LensAssetEnriched[] = []
    for (const asset of list) {
      const parentId = String(asset.parentId ?? '').trim()
      const selfId = idOf(asset)
      // 父级存在且非自身时才归为子级，防止脏数据里 parentId 指向自己造成死循环
      if (parentId && parentId !== selfId && byId.has(parentId)) {
        const bucket = childrenByParent.get(parentId)
        if (bucket) bucket.push(asset)
        else childrenByParent.set(parentId, [asset])
      } else {
        roots.push(asset)
      }
    }
    return { roots, childrenByParent }
  }

  const roleIdOf = (a: LensAssetEnriched): string => String(a.roleId || a.assetId || '')
  const sceneIdOf = (a: LensAssetEnriched): string => String(a.assetId || '')

  const { roots: roleRoots, childrenByParent: roleChildrenByParent } = splitParentChild(roleAssets, roleIdOf)
  const { roots: sceneRoots, childrenByParent: sceneChildrenByParent } = splitParentChild(sceneAssets, sceneIdOf)

  /** 子节点行内排布：父节点下方一排，逐个向右展开 */
  const CHILD_GAP_X = 420

  // 第 1 列：角色（主身份）+ 其分身（父下方一排）
  let roleCursorY = START_Y
  roleRoots.forEach((asset) => {
    const assetId = roleIdOf(asset)
    const children = roleChildrenByParent.get(assetId) ?? []
    // 角色：只展示三视图（threeImg），全身图/近身图不处理
    // 标题是业务名称（角色名）时保持原文；缺失才用 UI 类型文案，并记录中文 key 供渲染期翻译
    addNode(`role-${assetId}`, 'image', asset.characterName || '角色', { x: COL1_X, y: roleCursorY }, {
      roleId: asset.roleId,
      roleName: asset.characterName,
      imageUrl: asset.threeImg,
      referenceView: 'three_view',
      anchorBindings: [{ kind: 'character', entityId: assetId, label: asset.characterName, imageUrl: asset.threeImg }],
      source: 'lens_projection',
      nodeWidth: LENS_ASSET_NODE_WIDTH,
      nodeHeight: LENS_ASSET_MEDIA_HEIGHT,
      ...(asset.characterName ? null : { labelI18nKey: '角色' }),
      lensTypeLabel: '角色',
      assetCategory: 1,
      entityId: assetId,
      prompt: asset.description || '',
    })
    rememberAssetNode(1, assetId, `role-${assetId}`)
    // 分身：父节点下一排，逐个向右；标记 parentEntityId 供运行时编入分组框
    children.forEach((child, childIndex) => {
      const childId = roleIdOf(child)
      addNode(
        `role-${childId}`,
        'image',
        child.characterName || '角色',
        { x: COL1_X + (childIndex + 1) * CHILD_GAP_X, y: roleCursorY + ROW_GAP },
        {
          roleId: child.roleId,
          roleName: child.characterName,
          imageUrl: child.threeImg,
          referenceView: 'three_view',
          // 父角色图由「父→子派生连线」进入上游参考区（见 pushDerivedEdges），
          // 不在 anchorBindings 里重复挂，避免参考图重复与语义重叠。
          anchorBindings: [{ kind: 'character', entityId: childId, label: child.characterName, imageUrl: child.threeImg }],
          source: 'lens_projection',
          nodeWidth: LENS_ASSET_NODE_WIDTH,
          nodeHeight: LENS_ASSET_MEDIA_HEIGHT,
          ...(child.characterName ? null : { labelI18nKey: '角色' }),
          lensTypeLabel: '子造型',
          assetCategory: 1,
          entityId: childId,
          parentEntityId: assetId,
          cloneName: child.cloneName,
          prompt: child.description || '',
        },
      )
      rememberAssetNode(1, childId, `role-${childId}`)
    })
    // 有分身时占两排高度，避免与下一个主角色重叠
    roleCursorY += ROW_GAP * (children.length > 0 ? 2 : 1)
  })
  // 角色列总占用高度（供后续列定位参考）
  const roleColumnBottom = roleCursorY

  // 第 2 列：场景（主场景 + 其子场景）+ 道具
  let sceneCursorY = START_Y
  sceneRoots.forEach((asset) => {
    const assetId = sceneIdOf(asset)
    const children = sceneChildrenByParent.get(assetId) ?? []
    addNode(`scene-${assetId}`, 'image', asset.imgName || '场景', { x: COL2_X, y: sceneCursorY }, {
      imageUrl: asset.imgUrl,
      anchorBindings: [{ kind: 'scene', entityId: assetId, label: asset.imgName, imageUrl: asset.imgUrl }],
      source: 'lens_projection',
      nodeWidth: LENS_ASSET_NODE_WIDTH,
      nodeHeight: LENS_ASSET_MEDIA_HEIGHT,
      ...(asset.imgName ? null : { labelI18nKey: '场景' }),
      lensTypeLabel: '场景',
      assetCategory: 2,
      entityId: assetId,
      prompt: asset.description || '',
    })
    rememberAssetNode(2, assetId, `scene-${assetId}`)
    // 子场景：父场景下一排，逐个向右；标记 parentEntityId 供运行时编入分组框
    children.forEach((child, childIndex) => {
      const childId = sceneIdOf(child)
      addNode(
        `scene-${childId}`,
        'image',
        child.imgName || '场景',
        { x: COL2_X + (childIndex + 1) * CHILD_GAP_X, y: sceneCursorY + ROW_GAP },
        {
          imageUrl: child.imgUrl,
          // 主场景图由「父→子派生连线」进入上游参考区（见 pushDerivedEdges），
          // 不在 anchorBindings 里重复挂，避免参考图重复与语义重叠。
          anchorBindings: [{ kind: 'scene', entityId: childId, label: child.imgName, imageUrl: child.imgUrl }],
          source: 'lens_projection',
          nodeWidth: LENS_ASSET_NODE_WIDTH,
          nodeHeight: LENS_ASSET_MEDIA_HEIGHT,
          ...(child.imgName ? null : { labelI18nKey: '场景' }),
          lensTypeLabel: '子场景',
          assetCategory: 2,
          entityId: childId,
          parentEntityId: assetId,
          variantName: child.variantName,
          prompt: child.description || '',
        },
      )
      rememberAssetNode(2, childId, `scene-${childId}`)
    })
    sceneCursorY += ROW_GAP * (children.length > 0 ? 2 : 1)
  })
  // 道具接在场景列末尾
  const sceneColumnBottom = sceneCursorY
  propAssets.forEach((asset, index) => {
    const y = sceneColumnBottom + index * ROW_GAP
    const assetId = String(asset.assetId || '')
    addNode(`prop-${assetId}`, 'image', asset.imgName || '道具', { x: COL2_X, y }, {
      imageUrl: asset.imgUrl,
      anchorBindings: [{ kind: 'prop', entityId: assetId, label: asset.imgName, imageUrl: asset.imgUrl }],
      source: 'lens_projection',
      nodeWidth: LENS_ASSET_NODE_WIDTH,
      nodeHeight: LENS_ASSET_MEDIA_HEIGHT,
      ...(asset.imgName ? null : { labelI18nKey: '道具' }),
      lensTypeLabel: '道具',
      assetCategory: 3,
      entityId: assetId,
      prompt: asset.description || '',
    })
    rememberAssetNode(3, assetId, `prop-${assetId}`)
  })

  // 2. 剧本/台本文本节点（默认隐藏）：第 2 列道具下方，纵向按内容估算高度累计（避免叠加）
  const col2Count = propAssets.length
  const lastCol2Y = col2Count > 0
    ? sceneColumnBottom + (col2Count - 1) * ROW_GAP
    : sceneColumnBottom - ROW_GAP
  const estimateTextNodeHeight = (text: string): number => {
    const lines = Math.max(1, Math.ceil(String(text || '').length / 40))
    return Math.min(800, Math.max(160, lines * 20 + 80))
  }
  const TEXT_GAP = 40
  let scriptCursorY = lastCol2Y + 3 * 250
  // 节点标题是 UI 文案：label 存中文原文兜底，labelI18nKey 供渲染期按当前语言翻译
  addNode('script-content', 'text', '剧本原文', { x: COL2_X, y: scriptCursorY }, {
    prompt: script.content || '',
    hidden: true,
    source: 'lens_projection',
    labelI18nKey: '剧本原文',
    lensTypeLabel: '剧本',
  })
  scriptCursorY += estimateTextNodeHeight(script.content || '') + TEXT_GAP
  addNode('script-script-content', 'text', '台本', { x: COL2_X, y: scriptCursorY }, {
    prompt: script.scriptContent || '',
    hidden: true,
    source: 'lens_projection',
    labelI18nKey: '台本',
    lensTypeLabel: '台本',
  })

  // 3. 分镜节点（单个 lensShot 节点，参考生视频；按 storyboardOrder 纵向排列）
  // 纵向布局：y 按上一节点预估高度累计 + 间距，横竖屏都不叠加
  const SHOT_COL_X = 1300
  const SHOT_GAP = 40
  let shotCursorY = START_Y
  storyboards.forEach((shot, index) => {
    const order = shot.storyboardOrder ?? index + 1
    const y = shotCursorY
    const shotId = `storyboard-${shot.id}`
    // 该分镜引用的资产（场景/道具/角色/站位），从 assets 按 refId 关联
    const speakerList = String(shot.speakerName || '').split(',').map((s) => s.trim()).filter(Boolean)
    const refs = buildShotRefsFromAssets(assets, String(shot.id), speakerList)
    nodes.push({
      id: shotId,
      type: 'lensShot',
      position: { x: SHOT_COL_X, y },
      data: {
        kind: 'lensShot',
        // 分镜标题是 UI 文案（分镜+序号）：label 存中文原文兜底，渲染期按 key 插值翻译
        label: `分镜${order}`,
        labelI18nKey: '分镜{{order}}',
        labelI18nParams: { order },
        entityId: shot.id,
        sourceProjectId: dramaId,
        storyboardOrder: order,
        episodeNum: shot.episodeNum,
        timeOfDay: shot.timeOfDay,
        time: shot.time,
        prompt: shot.prompt,
        scriptContent: shot.scriptContent,
        selectedImageUrl: shot.selectedImageUrl,
        selectFileType: shot.selectFileType ?? 0,
        videoStatus: shot.videoStatus ?? 0,
        analyzeState: shot.analyzeState ?? 0,
        lineArtStatus: shot.lineArtStatus ?? 0,
        speakerName: shot.speakerName,
        refs,
        source: 'lens_projection',
      },
    })
    // 引用连线：该分镜引用的资产节点 → 分镜节点（同资产只连一次）
    const connectedAssets = new Set<string>()
    for (const a of assets) {
      if (String(a.refId) !== String(shot.id)) continue
      const cat = a.assetCategory ?? 0
      if (cat !== 1 && cat !== 2 && cat !== 3) continue // 站位等无画布节点
      const sourceId = assetNodeIdByKey.get(`${cat}:${a.assetId || a.roleId || ''}`)
      if (!sourceId || connectedAssets.has(sourceId)) continue
      connectedAssets.add(sourceId)
      edges.push({ id: `edge-ref-${sourceId}-${shotId}`, source: sourceId, target: shotId })
    }
    // 按上一节点高度累计下一个分镜的 y（防叠加）
    shotCursorY += estimateShotNodeHeight(shotAspects?.get(String(shot.id)) ?? null, Boolean(showRefs)) + SHOT_GAP
  })

  // 派生连线：父 → 子（主角色→分身、主场景→子场景），表达「派生/同构」关系。
  // 独立于分镜引用连线，即子节点无论是否被分镜引用，都能看出它从属于哪个父级。
  const pushDerivedEdges = (parentChildMap: Map<string, LensAssetEnriched[]>, category: number, nodePrefix: string) => {
    parentChildMap.forEach((children, parentEntityId) => {
      const parentNodeId = assetNodeIdByKey.get(`${category}:${parentEntityId}`)
      if (!parentNodeId) return
      children.forEach((child) => {
        const childEntityId = category === 1 ? roleIdOf(child) : sceneIdOf(child)
        const childNodeId = assetNodeIdByKey.get(`${category}:${childEntityId}`)
        if (!childNodeId || childNodeId === parentNodeId) return
        edges.push({
          id: `edge-derived-${parentNodeId}-${childNodeId}`,
          source: parentNodeId,
          target: childNodeId,
        })
      })
    })
  }
  pushDerivedEdges(roleChildrenByParent, 1, 'role')
  pushDerivedEdges(sceneChildrenByParent, 2, 'scene')

  return { nodes, edges }
}

/** 画布入口组件 */
export default function LensCanvasApp(): JSX.Element {
  // 嵌入 Lens 画布页时由宿主侧栏导航，隐藏画布内部的「返回分镜板」入口
  const embeddedInHost = isInHostIframe()
  const setLensProjectConfig = useUIStore((state) => state.setLensProjectConfig)
  const { dramaId, episode: initialEpisode } = useMemo(() => readQueryParams(), [])
  const [episodeNum, setEpisodeNum] = useState<number>(initialEpisode)
  const [currentLang, setCurrentLang] = useState<'zh' | 'en'>(() => getCurrentLanguage())
  const [episodes, setEpisodes] = useState<LensEpisodeBrief[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string>('')
  const [flowVersion, setFlowVersion] = useState<number>(0)
  const [savedAt, setSavedAt] = useState<string>('')
  const [showRefs, setShowRefs] = useState<boolean>(false)
  // 分镜组：默认打开；打开时所有分镜节点编入一个组合框（组内位置固定、按分镜序号排列）
  const [shotGroupOn, setShotGroupOn] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true
    const raw = window.localStorage.getItem('lens_shot_group')
    return raw === null ? true : raw === '1'
  })
  // 排列方向：column=垂直（默认）、flow=水平
  const [shotArrange, setShotArrange] = useState<'column' | 'flow'>(() => {
    if (typeof window === 'undefined') return 'column'
    return window.localStorage.getItem('lens_shot_arrange') === 'flow' ? 'flow' : 'column'
  })
  const shotGroupIdRef = useRef<string | null>(null)
  // 任务结果抽屉的目标节点：null 表示关闭。点节点上的入口按钮时按节点类型组装。
  const [taskResultTarget, setTaskResultTarget] = useState<TaskResultTarget | null>(null)
  // 是否可查看任务请求参数（仅管理员，与 lens 分镜板 canViewParams 同口径）
  const [canViewParams, setCanViewParams] = useState<boolean>(false)
  // 资产库弹窗状态
  const [assetLibraryOpened, setAssetLibraryOpened] = useState(false)
  const [assetLibraryMode, setAssetLibraryMode] = useState<'manage' | 'select'>('manage')
  // 「生成全部资产」批量生成状态：只提交画布中无图的资产节点，父子串行、同级并发（≤3）
  const [batchGenerating, setBatchGenerating] = useState(false)
  const [batchModalOpened, setBatchModalOpened] = useState(false)
  const [batchTotal, setBatchTotal] = useState(0)
  const [batchFinished, setBatchFinished] = useState(0)
  const [batchSkipped, setBatchSkipped] = useState(0)
  const [batchSuccess, setBatchSuccess] = useState(0)
  const [batchFailed, setBatchFailed] = useState(0)
  const [batchCurrentLabel, setBatchCurrentLabel] = useState('')
  const [batchFailedNames, setBatchFailedNames] = useState<string[]>([])
  const batchGeneratingRef = useRef(false)
  // 画布右下角「展开AI对话」气泡入口显隐：默认显示；读取配置失败也保持显示（入口不能因配置接口异常消失）
  const [aiChatEntryVisible, setAiChatEntryVisible] = useState<boolean>(true)
  // SKILL 超市按钮默认显示；配置接口失败也保持显示（不再因为配置读取失败导致按钮消失）
  const [skillMarketEntryVisible, setSkillMarketEntryVisible] = useState<boolean>(true)
  // 画布「配置」弹窗（顶部工具栏入口；数据与 lens 配置页同源）
  const [configModalOpened, setConfigModalOpened] = useState<boolean>(false)

  // 集数变化后把 URL 的 episode 参数同步为当前集：刷新不退回旧集，
  // 任务提交/轮询链路（从 URL 读 episode）也不会把任务记到旧集上。
  useEffect(() => {
    if (!dramaId) return
    syncEpisodeToUrl(episodeNum)
  }, [dramaId, episodeNum])

  // 加载剧配置到全局 store，供画布节点读取默认模型/画幅/分辨率。
  // 缓存策略收敛在 getStyleConfig 内部：本处传 forceRequest=true，
  // 保证每次打开页面（含刷新）都拿一次最新配置，其余场景读缓存不重复请求。
  //
  // 同时预加载模型列表：节点渲染时就能拿到模型能力（画幅/分辨率/时长区间），
  // 避免先按兜底值渲染再被修正的闪烁。image 与 imageEdit 共用一次请求。
  useEffect(() => {
    if (!dramaId) return
    getStyleConfig(dramaId, true)
      .then((config) => {
        // 接口无配置时保持 store 为 null，节点按模型接口默认值兜底
        if (config) setLensProjectConfig(config)
      })
      .catch((err) => {
        console.warn('[lens] 剧配置加载失败:', err)
      })
    // 预加载失败不阻断画布：节点内各自有兜底，此处只放弃预热
    void Promise.all([
      preloadLensModelOptions('video'),
      preloadLensModelOptions('image'),
    ]).catch(() => undefined)
  }, [dramaId, setLensProjectConfig])

  // 「配置」弹窗保存后（saveCanvasBasicSettings 广播 lens:configSaved）重新拉取剧配置，
  // 让画布节点的默认模型/画幅/分辨率等即时生效，无需刷新页面。
  useEffect(() => {
    if (!dramaId) return
    const handleConfigSaved = () => {
      getStyleConfig(dramaId, true)
        .then((config) => {
          if (config) setLensProjectConfig(config)
        })
        .catch((err) => {
          console.warn('[lens] 配置保存后刷新剧配置失败:', err)
        })
    }
    window.addEventListener('lens:configSaved', handleConfigSaved)
    return () => window.removeEventListener('lens:configSaved', handleConfigSaved)
  }, [dramaId, setLensProjectConfig])
  
  // 已保存 flow 里的布局设置（排列方向 + 分组开关）：与当前一致时沿用保存的位置，不重新排列
  const loadedLayoutMetaRef = useRef<{ direction: 'column' | 'flow'; groupOn: boolean } | null>(null)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadedForRef = useRef<string>('')
  // 最新 flow 版本（ref 同步，避免并发保存读到旧 version 触发「已被他人修改」）
  const flowVersionRef = useRef<number>(0)  // 保存进行中标志：防 debounce 自动保存与切集保存并发
  const savingRef = useRef<boolean>(false)
  // 最近一次「已成功保存」内容的签名：与当前内容一致时跳过保存，避免空写入。
  // 加载新集时置 null，保证新集的首次保存一定落库。
  const lastSavedSignatureRef = useRef<string | null>(null)
  /** 刷新后尚未建立「已保存」签名基准：首次自动保存只记录基准，不写库 */
  const pendingInitialSignatureRef = useRef(false)
  // 父子分组（分身/子场景）创建出的组框ID：整理画布时先解除、再重建
  const childGroupIdsRef = useRef<string[]>([])
  // 最近一次投影结果缓存：整理画布时恢复默认布局
  const lastProjectionRef = useRef<{ nodes: Node[]; edges: Edge[] } | null>(null)
  // 画布实例 API（视口读写经 Canvas ref 暴露，绕开 ReactFlowProvider 层级）
  const canvasApiRef = useRef<CanvasHandle>(null)
  /**
   * 「排列」按钮触发的方向切换标记。
   *
   * <p>点「排列」时 onShotArrangeChange 已立即按新方向整理一次画布；shotArrange 变化
   * 又会触发下方「加载/恢复 flow」用的 effect，不跳过就会再整理一轮，导致节点被反复
   * 解除/重建分组、选中工具栏连续闪现。该标记只消费一次，effect 读到即跳过。
   */
  const arrangeFromButtonRef = useRef(false)

  // 读画布 store 状态与操作
  const nodes = useRFStore((s) => s.nodes)
  const edges = useRFStore((s) => s.edges)
  const load = useRFStore((s) => s.load)

  /** 切换引用行显隐（画布顶部开关，更新所有 lensShot 节点的 showRefs） */
  const toggleShowRefs = useCallback((checked: boolean) => {
    setShowRefs(checked)
    const state = useRFStore.getState()
    useRFStore.setState({
      nodes: state.nodes.map((n) =>
        n.type === 'lensShot' ? { ...n, data: { ...(n.data as Record<string, unknown>), showRefs: checked } } : n,
      ),
      edges: state.edges,
    })
  }, [])

  /**
   * 应用分镜组：按分镜序号排序 → 放到目标区域（垂直=最右侧 / 水平=最底部）→ 编入组合框 → 按方向排列 → 组内固定不可拖动
   */
  const applyShotGroup = useCallback((direction: 'column' | 'flow') => {
    const store = useRFStore.getState()
    const shots = store.nodes.filter((n) => n.type === 'lensShot')
    if (shots.length === 0) return
    // 已有组先解除，避免重复编组；这是程序化重建分组，解除出来的节点不应短暂选中
    const existing = shots.find((n) => n.parentId)?.parentId
    if (existing) store.ungroupGroupNode(existing, { keepSelection: false })
    // 目标区域：与「分镜组关闭」时的分镜位置一致（垂直→图片右侧；水平→剧本列右侧、图片下方）
    const origin = computeShotAreaOrigin(useRFStore.getState().nodes, direction)
    const baseX = origin.x
    const baseY = origin.y
    // 按分镜序号设置初始位置（排序基准为分镜序号，并落到目标区域）
    const ordered = [...shots].sort(
      (a, b) => Number((a.data as { storyboardOrder?: number })?.storyboardOrder ?? 0) - Number((b.data as { storyboardOrder?: number })?.storyboardOrder ?? 0),
    )
    const orderIndex = new Map(ordered.map((n, i) => [n.id, i] as const))
    useRFStore.setState({
      nodes: useRFStore.getState().nodes.map((n) => {
        const idx = orderIndex.get(n.id)
        if (idx === undefined) return n
        return { ...n, position: { x: baseX + idx * 10, y: baseY + idx * 10 } }
      }),
    })
    const groupId = useRFStore.getState().createGroupForNodeIds(ordered.map((n) => n.id), '分镜组')
    if (!groupId) return
    shotGroupIdRef.current = groupId
    // 组名是 UI 文案：label 存中文原文，labelI18nKey 供 GroupNode 渲染期按当前语言翻译；
    // 同时把组内节点固定为不可拖动。
    useRFStore.setState({
      nodes: useRFStore.getState().nodes.map((n) => {
        if (n.id === groupId) {
          return { ...n, data: { ...(n.data || {}), labelI18nKey: '分镜组' } }
        }
        return n.parentId === groupId ? { ...n, draggable: false } : n
      }),
    })
    // 等节点渲染测量完成后再排列并适配组框尺寸（竖版节点更高时组框需要跟着变高）
    window.setTimeout(() => {
      if (shotGroupIdRef.current !== groupId) return
      useRFStore.getState().arrangeGroupChildren(groupId, direction)
    }, 120)
    // 组框适配多时机重试：媒体（视频/图片）加载完成后节点高度变化，需再次适配
    ;[200, 600, 1400].forEach((delay) => {
      window.setTimeout(() => {
        if (shotGroupIdRef.current !== groupId) return
        useRFStore.getState().fitGroupToChildren(groupId)
      }, delay)
    })
  }, [])

  /** 解除分镜组：组合框消失、节点位置保持不变、恢复可拖动 */
  const clearShotGroup = useCallback(() => {
    const store = useRFStore.getState()
    const gid = shotGroupIdRef.current
      ?? store.nodes.find((n) => n.type === 'lensShot' && n.parentId)?.parentId
      ?? null
    if (gid) store.ungroupGroupNode(gid)
    useRFStore.setState({
      nodes: useRFStore.getState().nodes.map((n) => (n.type === 'lensShot' ? { ...n, draggable: true } : n)),
    })
    shotGroupIdRef.current = null
  }, [])

  /**
   * 应用父子分组：把每个父级（主角色/主场景）的子节点（分身/子场景）编入一个分组框。
   *
   * 规则：父节点留在组外，子节点同属一个组框；同一父级的多个子节点共用一个组。
   * 组框名取「父节点标签 · 子节点类型」（如「陆念安 · 分身」「办公室 · 子场景」），
   * 便于直接看出组内是哪种派生节点。
   *
   * 与分镜组一致地采用「运行时编组」：投影只负责标记 parentEntityId 与初始位置，
   * 组框尺寸依赖节点实际测量值，必须等渲染后再编组并适配。
   */
  const applyParentChildGroups = useCallback((): void => {
    const store = useRFStore.getState()
    // 幂等处理：先解除已存在的父子分组（组内子节点带 parentEntityId 即视为父子分组），
    // 避免重复调用（加载后 + 整理画布）叠加出多个组框。分镜组由 applyShotGroup 管理，不动。
    const existingChildGroupIds = new Set<string>()
    for (const n of store.nodes) {
      if (n.type !== 'groupNode') continue
      const isChildGroup = store.nodes.some(
        (child) => child.parentId === n.id
          && String((child.data as { parentEntityId?: string })?.parentEntityId ?? '').trim(),
      )
      if (isChildGroup) existingChildGroupIds.add(n.id)
    }
    // 解除旧组时记录组内子节点，解除后需恢复其可拖拽状态
    const releasedChildIds = new Set<string>()
    for (const gid of existingChildGroupIds) {
      for (const n of useRFStore.getState().nodes) {
        if (n.parentId === gid) releasedChildIds.add(n.id)
      }
      // 程序化重建分组：解除出来的子节点不置选中，避免选中工具栏（任务结果/提示词区）闪现
      useRFStore.getState().ungroupGroupNode(gid, { keepSelection: false })
    }
    if (releasedChildIds.size > 0) {
      useRFStore.setState({
        nodes: useRFStore.getState().nodes.map((n) =>
          releasedChildIds.has(n.id) ? { ...n, draggable: true } : n,
        ),
      })
    }
    childGroupIdsRef.current = []

    const all = useRFStore.getState().nodes
    // 按 parentEntityId 收集子节点（同父级一个组），并记录子节点的资产类别用于命名
    const childGroups = new Map<string, { ids: string[]; category: number }>()
    for (const n of all) {
      if (n.type === 'groupNode') continue
      const data = n.data as { parentEntityId?: string; assetCategory?: number }
      const parentEntityId = String(data?.parentEntityId ?? '').trim()
      if (!parentEntityId) continue
      const category = Number(data?.assetCategory ?? 0)
      const bucket = childGroups.get(parentEntityId)
      if (bucket) {
        bucket.ids.push(n.id)
        // 类别以子节点自身为准；同组内类别一致，取首个有效值即可
        if (!bucket.category && category) bucket.category = category
      } else {
        childGroups.set(parentEntityId, { ids: [n.id], category })
      }
    }
    if (childGroups.size === 0) return

    // assetCategory=1 → 分身；2 → 子场景（3 道具目前无子级，兜底用同构）
    // 组名 = 父级业务名 + UI 后缀：label 存中文原文兜底，labelI18nKey 用带 {{name}} 的模板，
    // 父级业务名作为参数传入（业务名本身不翻译）。
    const groupLabelOf = (
      parentEntityId: string,
      category: number,
    ): { label: string; labelI18nKey: string; labelI18nParams?: Record<string, string | number> } => {
      const parent = all.find(
        (n) => String((n.data as { entityId?: string })?.entityId ?? '') === parentEntityId,
      )
      // 父级有 labelI18nKey 说明 label 只是 UI 兜底文案（如“角色”），不能当作业务名参与组名
      const parentData = (parent?.data ?? {}) as { label?: string; labelI18nKey?: string }
      const label = parentData.labelI18nKey ? '' : String(parentData.label ?? '').trim()
      const suffix = category === 1 ? '子造型' : category === 2 ? '子场景' : '同构'
      if (!label) return { label: suffix, labelI18nKey: suffix }
      return {
        label: `${label} · ${suffix}`,
        labelI18nKey: `{{name}} · ${suffix}`,
        labelI18nParams: { name: label },
      }
    }

    childGroups.forEach(({ ids, category }, parentEntityId) => {
      const groupLabel = groupLabelOf(parentEntityId, category)
      const groupId = useRFStore.getState().createGroupForNodeIds(ids, groupLabel.label)
      if (!groupId) return
      // 顶部留出可拖拽带：子节点固定在组内不可拖，其标题栏紧贴组框顶部时会被误认作
      // 组框标题，用户拖它拖不动。留白后组框顶部本身就是可拖拽区域。
      useRFStore.setState({
        nodes: useRFStore.getState().nodes.map((n) =>
          n.id === groupId
            ? {
                ...n,
                data: {
                  ...(n.data || {}),
                  topPadding: CHILD_GROUP_DRAG_BAND,
                  labelI18nKey: groupLabel.labelI18nKey,
                  ...(groupLabel.labelI18nParams ? { labelI18nParams: groupLabel.labelI18nParams } : null),
                },
              }
            : n,
        ),
      })
      // 设置 topPadding 后立即按新规则重算组框尺寸与位置
      useRFStore.getState().fitGroupToChildren(groupId)
      childGroupIdsRef.current.push(groupId)
    })

    // 组内子节点固定不可拖拽：与分镜组一致，防止把子角色/子场景拖出组框导致脱离归属
    const createdGroupIdSet = new Set(childGroupIdsRef.current)
    if (createdGroupIdSet.size > 0) {
      useRFStore.setState({
        nodes: useRFStore.getState().nodes.map((n) =>
          n.parentId && createdGroupIdSet.has(n.parentId) ? { ...n, draggable: false } : n,
        ),
      })
    }

    // 组框尺寸适配：媒体加载完成后节点高度会变化，多时机重试
    const createdGroupIds = [...childGroupIdsRef.current]
    ;[120, 400, 1000].forEach((delay) => {
      window.setTimeout(() => {
        const state = useRFStore.getState()
        for (const gid of createdGroupIds) {
          // 组可能已被用户解除或重新整理，存在才适配
          if (state.nodes.some((n) => n.id === gid && n.type === 'groupNode')) {
            useRFStore.getState().fitGroupToChildren(gid)
          }
        }
      }, delay)
    })
  }, [])

  /**
   * 按方向整理整个画布（点击左下「排列」触发）：
   * - 垂直：剧本/台本最左纵排 → 图片（角色/场景/道具）纵排 → 分镜纵排（组开时为组框，位于最右）
   * - 水平：剧本/台本最左纵排 → 图片横排（在上）→ 分镜横排（在下，组开时为组框位于最底）
   *
   * 父子数据（主角色+分身、主场景+子场景）按「父节点 + 其子节点」作为一个整体占位：
   * 角色列按父角色逐个纵向排，每个父角色右侧展开其分身，避免父子被拆散。
   */
  const arrangeByDirection = useCallback((direction: 'column' | 'flow') => {
    const store = useRFStore.getState()
    const all = store.nodes
    // 整理前先解除全部旧组合（节点位置统一按绝对坐标计算）。
    // 画布上可能同时存在分镜组与多个父子分组（分身/子场景），必须全部解除，
    // 否则残留的组会与后续重建的组嵌套或错位。
    const groupIds = all.filter((n) => n.type === 'groupNode').map((n) => n.id)
    if (groupIds.length > 0) {
      // 解除前记录组内子节点，解除后恢复可拖拽（组内节点此前被固定为不可拖）
      const groupIdSet = new Set(groupIds)
      const releasedIds = new Set<string>()
      for (const n of all) {
        if (n.parentId && groupIdSet.has(n.parentId)) releasedIds.add(n.id)
      }
      // 整理布局是程序化行为：解除出来的节点不置选中，否则会闪现节点的选中工具栏
      for (const gid of groupIds) {
        useRFStore.getState().ungroupGroupNode(gid, { keepSelection: false })
      }
      if (releasedIds.size > 0) {
        useRFStore.setState({
          nodes: useRFStore.getState().nodes.map((n) =>
            releasedIds.has(n.id) ? { ...n, draggable: true } : n,
          ),
        })
      }
    }
    childGroupIdsRef.current = []

    const sizeOf = arrangeNodeSize
    const isScriptNode = isLensScriptNode
    const isAssetNode = isLensAssetNode

    const current = useRFStore.getState().nodes
    const scripts = current.filter(isScriptNode)
    const assets = current.filter(isAssetNode)
    // 资产分两组：角色（第 1 组）与场景/道具（第 2 组，排在角色的下一列/下一排）
    const roleAssets = assets.filter((n) => Number((n.data as { assetCategory?: number })?.assetCategory) === 1)
    const scenePropAssets = assets.filter((n) => {
      const cat = Number((n.data as { assetCategory?: number })?.assetCategory)
      return cat === 2 || cat === 3
    })
    const shots = current.filter((n) => n.type === 'lensShot').sort(
      (a, b) => Number((a.data as { storyboardOrder?: number })?.storyboardOrder ?? 0) - Number((b.data as { storyboardOrder?: number })?.storyboardOrder ?? 0),
    )

    /**
     * 把一组资产按「父 + 其子节点」拆成若干单元，保持父子相邻。
     * 返回顺序：父节点紧跟着它的子节点，再进入下一个父节点。
     */
    const groupByParent = (list: Node[]): Array<{ parent: Node; children: Node[] }> => {
      const entityIdOf = (n: Node): string => String((n.data as { entityId?: string })?.entityId ?? '')
      const byId = new Map(list.map((n) => [entityIdOf(n), n] as const))
      const childrenOf = new Map<string, Node[]>()
      const roots: Node[] = []
      for (const n of list) {
        const parentEntityId = String((n.data as { parentEntityId?: string })?.parentEntityId ?? '').trim()
        if (parentEntityId && byId.has(parentEntityId)) {
          const bucket = childrenOf.get(parentEntityId)
          if (bucket) bucket.push(n)
          else childrenOf.set(parentEntityId, [n])
        } else {
          roots.push(n)
        }
      }
      const units = roots.map((parent) => ({ parent, children: childrenOf.get(entityIdOf(parent)) ?? [] }))
      // 父节点缺失的子节点（父未被引用）作为独立单元保留，避免节点丢失
      const placed = new Set<string>()
      units.forEach((u) => {
        placed.add(entityIdOf(u.parent))
        u.children.forEach((c) => placed.add(entityIdOf(c)))
      })
      list.forEach((n) => {
        if (!placed.has(entityIdOf(n))) units.push({ parent: n, children: [] })
      })
      return units
    }

    const START = ARRANGE_START
    const GAP = ARRANGE_GAP
    const SECTION_GAP = ARRANGE_SECTION_GAP
    const nextPos = new Map<string, { x: number; y: number }>()

    // 1. 剧本/台本：无论哪种排列都放最左侧，纵向排列
    let scriptCursorY = START
    let scriptColWidth = 0
    scripts.forEach((n) => {
      nextPos.set(n.id, { x: START, y: scriptCursorY })
      scriptCursorY += sizeOf(n).h + GAP
      scriptColWidth = Math.max(scriptColWidth, sizeOf(n).w)
    })
    const contentX = START + (scripts.length > 0 ? scriptColWidth + SECTION_GAP : 0)

    const roleUnits = groupByParent(roleAssets)
    const scenePropUnits = groupByParent(scenePropAssets)

    if (direction === 'column') {
      // 2. 角色：每个父角色占一列（父在上，其分身在其右侧同排展开）
      let roleColWidth = 0
      let roleCursorY = START
      roleUnits.forEach((unit) => {
        nextPos.set(unit.parent.id, { x: contentX, y: roleCursorY })
        let childX = contentX + sizeOf(unit.parent).w + GAP
        let unitHeight = sizeOf(unit.parent).h
        unit.children.forEach((child) => {
          nextPos.set(child.id, { x: childX, y: roleCursorY })
          childX += sizeOf(child).w + GAP
          unitHeight = Math.max(unitHeight, sizeOf(child).h)
        })
        roleColWidth = Math.max(roleColWidth, childX - contentX - GAP)
        roleCursorY += unitHeight + GAP
      })
      // 3. 场景/道具：角色的下一列纵向排列（同样保持父子同排）
      const sceneColX = contentX + (roleUnits.length > 0 ? roleColWidth + SECTION_GAP : 0)
      let sceneColWidth = 0
      let sceneCursorY = START
      scenePropUnits.forEach((unit) => {
        nextPos.set(unit.parent.id, { x: sceneColX, y: sceneCursorY })
        let childX = sceneColX + sizeOf(unit.parent).w + GAP
        let unitHeight = sizeOf(unit.parent).h
        unit.children.forEach((child) => {
          nextPos.set(child.id, { x: childX, y: sceneCursorY })
          childX += sizeOf(child).w + GAP
          unitHeight = Math.max(unitHeight, sizeOf(child).h)
        })
        sceneColWidth = Math.max(sceneColWidth, childX - sceneColX - GAP)
        sceneCursorY += unitHeight + GAP
      })
      // 4. 分镜：组关闭时在图片右侧纵向排列，与图片之间空出一个图片宽度
      if (!shotGroupOn) {
        const assetsWidth = (roleUnits.length + scenePropUnits.length > 0
          ? Math.max(roleColWidth, scenePropUnits.length > 0 ? roleColWidth + SECTION_GAP + sceneColWidth : 0)
          : 0)
        const gapByImage = roleColWidth || sceneColWidth || 480
        const assetRight = contentX + assetsWidth + gapByImage + SECTION_GAP
        let shotY = START
        shots.forEach((n) => {
          nextPos.set(n.id, { x: assetRight, y: shotY })
          shotY += sizeOf(n).h + GAP
        })
      }
    } else {
      // 2. 角色：父角色逐个横向排列，其分身排在父的下方一排
      let roleCursorX = contentX
      let roleRowHeight = 0
      roleUnits.forEach((unit) => {
        const parentSize = sizeOf(unit.parent)
        nextPos.set(unit.parent.id, { x: roleCursorX, y: START })
        let unitWidth = parentSize.w
        unit.children.forEach((child, childIndex) => {
          nextPos.set(child.id, { x: roleCursorX + childIndex * (parentSize.w + GAP), y: START + parentSize.h + GAP })
          unitWidth = Math.max(unitWidth, (childIndex + 1) * (parentSize.w + GAP) - GAP)
          roleRowHeight = Math.max(roleRowHeight, parentSize.h + GAP + sizeOf(child).h)
        })
        if (unit.children.length === 0) roleRowHeight = Math.max(roleRowHeight, parentSize.h)
        roleCursorX += unitWidth + GAP
      })
      // 3. 场景/道具：角色的下一排横向排列
      const sceneRowY = START + (roleUnits.length > 0 ? roleRowHeight + SECTION_GAP : 0)
      let sceneCursorX = contentX
      let sceneRowHeight = 0
      scenePropUnits.forEach((unit) => {
        const parentSize = sizeOf(unit.parent)
        nextPos.set(unit.parent.id, { x: sceneCursorX, y: sceneRowY })
        let unitWidth = parentSize.w
        unit.children.forEach((child, childIndex) => {
          nextPos.set(child.id, { x: sceneCursorX + childIndex * (parentSize.w + GAP), y: sceneRowY + parentSize.h + GAP })
          unitWidth = Math.max(unitWidth, (childIndex + 1) * (parentSize.w + GAP) - GAP)
          sceneRowHeight = Math.max(sceneRowHeight, parentSize.h + GAP + sizeOf(child).h)
        })
        if (unit.children.length === 0) sceneRowHeight = Math.max(sceneRowHeight, parentSize.h)
        sceneCursorX += unitWidth + GAP
      })
      // 4. 分镜：组关闭时在图片下方横向排列，与图片之间同样空出一个图片宽度
      if (!shotGroupOn) {
        const assetsBottom = scenePropUnits.length > 0
          ? sceneRowY + sceneRowHeight
          : (roleUnits.length > 0 ? START + roleRowHeight : START - SECTION_GAP)
        const gapByImage = 480
        const shotY = assetsBottom + gapByImage + SECTION_GAP
        let shotX = contentX
        shots.forEach((n) => {
          nextPos.set(n.id, { x: shotX, y: shotY })
          shotX += sizeOf(n).w + GAP
        })
      }
    }

    useRFStore.setState({
      nodes: useRFStore.getState().nodes.map((n) => {
        const p = nextPos.get(n.id)
        return p ? { ...n, position: p, parentId: undefined } : n
      }),
    })

    // 4. 分镜组：开启时重新编组并按方向排列（垂直→最右、水平→最底）
    if (shotGroupOn) {
      window.setTimeout(() => applyShotGroup(direction), 80)
    }
    // 5. 父子分组：子节点编入组框（父节点留在组外），需等分镜组先落位再编组
    window.setTimeout(() => applyParentChildGroups(), shotGroupOn ? 240 : 120)
  }, [shotGroupOn, applyShotGroup, applyParentChildGroups])

  /**
   * 重新投影当前集：生台本/拆分镜完成后刷新画布。
   *
   * <p>与「重新打开画布」同口径：重拉 listStoryboards + getEpisodeAssets + getScriptContent
   * 后重建投影节点。台本内容更新在 text 节点的 prompt 上，分镜更新则是整体替换
   * lensShot 节点（重新拆分后分镜 id 会变，旧节点必须移除，否则会作为幽灵节点残留）。</p>
   *
   * <p>自由节点（用户的生成结果载体）无法由投影重建，必须原样保留；
   * 同 id 的投影节点沿用用户拖拽调整过的尺寸，避免刷新后节点尺寸跳变。</p>
   */
  const refreshLensProjection = useCallback(async (): Promise<void> => {
    if (!dramaId) return
    const targetEpisode = episodeNum
    // 1. 重拉 lens 业务数据并重建投影（复用打开画布时的同一投影函数）
    const [storyboards, assets, script] = await Promise.all([
      listStoryboards(dramaId, targetEpisode),
      getEpisodeAssets(dramaId, targetEpisode),
      getScriptContent(dramaId, targetEpisode),
    ])
    const shotAspects = await loadShotAspects(storyboards)
    const projected = buildCanvasNodes({ storyboards, assets, script, dramaId, shotAspects, showRefs })
    lastProjectionRef.current = projected

    // 2. 先解除现有分组：分镜组/父子组都基于旧投影，组内旧分镜节点即将被替换。
    //    直接丢弃组框节点会留下悬空 parentId，因此逐个解除（子节点位置转为绝对坐标）。
    //    嵌套组可能一层套一层，循环处理直到没有组框为止（加保护上限防脏数据死循环）。
    for (let guard = 0; guard < 5; guard += 1) {
      const groupIds = useRFStore.getState().nodes.filter((n) => n.type === 'groupNode').map((n) => n.id)
      if (groupIds.length === 0) break
      groupIds.forEach((groupId) => useRFStore.getState().ungroupGroupNode(groupId, { keepSelection: false }))
    }

    // 3. 组装节点：自由节点保留，投影节点以最新投影为准
    const store = useRFStore.getState()
    const freeNodes = store.nodes.filter((n) => !isLensProjectionNode(n))
    const freeIds = new Set(freeNodes.map((n) => n.id))
    // 两侧端点都在自由节点上的连线才保留；涉及投影节点的连线由投影重新生成
    const freeEdges = store.edges.filter((e) => freeIds.has(e.source) && freeIds.has(e.target))
    const previousById = new Map(store.nodes.filter(isLensProjectionNode).map((n) => [n.id, n] as const))
    const mergedProjectionNodes = projected.nodes.map((node) => {
      const previous = previousById.get(node.id)
      if (!previous) return node
      const previousData = (previous.data || {}) as Record<string, unknown>
      return {
        ...previous,
        data: {
          ...previousData,
          ...(node.data as Record<string, unknown>),
          // 用户手动调整过的尺寸/尺寸标记以画布为准；其余业务字段一律以最新投影覆盖
          ...(typeof previousData.nodeWidth === 'number' ? { nodeWidth: previousData.nodeWidth } : null),
          ...(typeof previousData.nodeHeight === 'number' ? { nodeHeight: previousData.nodeHeight } : null),
          ...(previousData.nodeSizeManual === true ? { nodeSizeManual: true } : null),
        },
      }
    })
    load({ nodes: [...mergedProjectionNodes, ...freeNodes], edges: [...projected.edges, ...freeEdges] })
    // 4. 按当前排列方向重排并重建分镜组/父子分组：新分镜落位、组框按实际测量尺寸适配
    window.setTimeout(() => {
      arrangeByDirection(shotArrange)
    }, 120)
  }, [dramaId, episodeNum, showRefs, load, arrangeByDirection, shotArrange])

  /**
   * 自由文本节点「拆分镜」能力：正文直接送 /api/canvas/splitShot，
   * 结果在画布上生成分镜节点 + 角色/场景/道具分组节点 + 连线（不写 lens 业务表）。
   * 与下面的剧本/台本链路互不影响：带 dramaId 的 lens 剧本/台本节点仍走原链路。
   */
  const freeformSplit = useFreeformSplit()

  /** 剧本节点「生台本 / 拆分镜」能力：接口调用、轮询与完成后刷新都在宿主完成，节点只渲染按钮 */
  const lensScriptGeneration = useLensScriptGeneration({
    dramaId,
    episodeNum,
    onRefresh: refreshLensProjection,
    // 投影加载完成后才恢复未完成任务监控：加载中画布节点还没建立，既无法判断也不需要刷新
    ready: !loading && Boolean(dramaId) && loadedForRef.current === `${dramaId}:${episodeNum}`,
  })

  /**
   * 计算保存内容的签名（用于跳过无实质变更的保存）。
   *
   * 只对「会被持久化且影响结果」的字段取签名：节点编排、连线、视口、布局元信息。
   * 不含节点选中态、拖动中状态等运行期字段，避免点击/选中就触发保存。
   *
   * 采用 JSON 序列化后比较字符串，而不是 MD5：一是浏览器端无需引入哈希库，
   * 二是 JSON.stringify 同时可直接作为请求体，避免「算一次哈希再序列化一次」的重复开销。
   */
  const buildFlowSignature = useCallback((payload: {
    nodes: Node[]
    edges: Edge[]
    viewport: { x: number; y: number; zoom: number }
    arrangeDirection: 'column' | 'flow'
    shotGroupOn: boolean
  }): { signature: string; data: Record<string, unknown> } => {
    // flow 只持久化自由边：投影引用边由 buildCanvasNodes 按最新业务数据重建，不能写进 flow
    // （否则业务数据变化后 flow 里的旧投影边会变成幽灵边；历史版本曾因 reload 丢边把 flow 写坏）。
    const projectionNodeIds = collectLensProjectionNodeIds(payload.nodes)
    const freeEdges = dedupeLensEdges(payload.edges.filter((edge) => !isLensProjectionEdge(edge, projectionNodeIds)))
    const data: Record<string, unknown> = {
      nodes: serializeNodesForFlow(payload.nodes),
      edges: freeEdges,
      viewport: payload.viewport,
      layoutVersion: LAYOUT_VERSION,
      arrangeDirection: payload.arrangeDirection,
      shotGroupOn: payload.shotGroupOn,
    }
    // 签名复用同一份序列化结果，避免「算签名」与「发请求」各序列化一次
    return { signature: JSON.stringify(data), data }
  }, [])

  /** 保存当前编排（立即，切集前用）。用 ref 记录最新版本，避免并发保存读到旧 version */
  const saveNow = useCallback(async (targetEpisode: number, snapshot: { nodes: Node[]; edges: Edge[] }): Promise<boolean> => {
    if (!dramaId || savingRef.current) return false
    const viewport = canvasApiRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 }
    // 无实质变更则跳过：避免定时器、切换开关、加载后重排等场景产生大量空写入
    const { signature, data } = buildFlowSignature({
      nodes: snapshot.nodes,
      edges: snapshot.edges,
      viewport,
      arrangeDirection: shotArrange,
      shotGroupOn,
    })
    // 首次保存（尚无 flow）必须落库；已有 flow 且内容未变则直接跳过
    if (signature === lastSavedSignatureRef.current) return true
    savingRef.current = true
    try {
      const res = await saveFlow(dramaId, targetEpisode, {
        name: $t('第{{targetEpisode}}集', { targetEpisode: targetEpisode }),
        data,
        version: flowVersionRef.current,
      })
      // 仅在保存成功后记录签名，失败时下次仍可重试
      lastSavedSignatureRef.current = signature
      // 后端返回的是「本次保存后库中的真实版本号」，直接采用，不能自行 +1：
      // 新增编排时后端版本号从 1 开始，这里再 +1 会让同一会话里第二次保存被判成「已被他人修改」
      flowVersionRef.current = res?.version ?? flowVersionRef.current
      setFlowVersion(flowVersionRef.current)
      // 同一集再次保存时 id 不变，但首次保存会新建 flow，必须同步给提交链路
      // （自由节点的任务归属要用它写 task_queue.scene_id）
      setLensCanvasFlowId(res?.id ?? null)
      setSavedAt(new Date().toLocaleTimeString())
      return true
    } catch (err) {
      // 顶部提示只展示失败原因：接口方法/地址由接口层写进控制台日志，不暴露给用户
      const reason = lensErrorReason(err)
      if (reason.includes('已被他人修改')) {
        setError($('编排已被他人修改，请刷新后重试'))
      } else {
        setError($t('编排保存失败：{{value}}', { value: reason || $('保存失败') }))
      }
      return false
    } finally {
      savingRef.current = false
    }
  }, [dramaId, setSavedAt, shotArrange, shotGroupOn])

  /** 切集：先自动保存当前集，再加载新集 */
  const switchEpisode = useCallback(async (next: number) => {
    if (next === episodeNum) return
    const snapshot = { nodes: useRFStore.getState().nodes, edges: useRFStore.getState().edges }
    await saveNow(episodeNum, snapshot) // 切集前自动保存当前集（不等 debounce）
    setEpisodeNum(next)
  }, [episodeNum, saveNow])

  /**
   * 画布 Agent 写完 flow 后的轻量 reload。
   *
   * <p>为什么不直接调 loadEpisode：它有幂等守卫（同一 dramaId:episode 直接 return），
   * 同一集再调不会真正重新读取 flow。</p>
   *
   * <p>合并语义见 {@link mergeLensFlowIntoStore}：自由节点的 data 以 flow 为准（保证 flow_patch 修改生效），
   * 投影节点的 data 以当前 store 业务快照为准（避免用 flow 旧快照覆盖最新投影）；位置/类型始终以 flow 为准。</p>
   *
   * @returns reload 结果与新增节点 id（供 autoRun）
   */
  const reloadFlowForAgent = useCallback(async (): Promise<{ reloaded: boolean; newNodeIds: string[] }> => {
    if (!dramaId) return { reloaded: false, newNodeIds: [] }
    const store = useRFStore.getState()
    const currentNodes = store.nodes
    const currentNodeIds = new Set(currentNodes.map((node) => String(node.id || '').trim()).filter(Boolean))
    const flow = await getFlow(dramaId, episodeNum)
    // 关键：必须同步版本号，否则 debounce 自动保存会用旧 version 触发「已被他人修改」
    flowVersionRef.current = flow?.version ?? flowVersionRef.current
    setFlowVersion(flowVersionRef.current)
    setLensCanvasFlowId(flow?.id ?? null)
    if (!flow?.data) return { reloaded: false, newNodeIds: [] }
    let parsed: { nodes?: Node[]; edges?: Edge[] }
    try {
      parsed = JSON.parse(flow.data) as { nodes?: Node[]; edges?: Edge[] }
    } catch {
      return { reloaded: false, newNodeIds: [] }
    }
    const flowNodes = Array.isArray(parsed.nodes) ? parsed.nodes : []
    const flowEdges = Array.isArray(parsed.edges) ? parsed.edges : []
    const merged = mergeLensFlowIntoStore({ flowNodes, flowEdges, currentNodes, currentEdges: store.edges })
    // 先归一化再落 store：保存签名必须基于实际加载进 store 的节点（尺寸/接口错误节点修复后），
    // 否则签名与 store 不一致，debounce 自动保存会误判为"有变更"而重复写库。
    const normalizedNodes = normalizeImageNodeSize(reviveInterfaceErrorNodes(merged.nodes))
    store.load({ nodes: normalizedNodes, edges: merged.edges })
    // reload 加载的就是服务端刚写库的内容：同步保存签名，避免 debounce 自动保存把同一份数据再写一次
    const viewport = canvasApiRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 }
    lastSavedSignatureRef.current = buildFlowSignature({
      nodes: normalizedNodes,
      edges: merged.edges,
      viewport,
      arrangeDirection: shotArrange,
      shotGroupOn,
    }).signature
    useUIStore.getState().setDirty(false)
    return { reloaded: true, newNodeIds: merged.newNodeIds }
  }, [dramaId, episodeNum, buildFlowSignature, shotArrange, shotGroupOn])

  /**
   * 把画布 Agent 的 reload 句柄注册到 window：
   * - __lensCanvasAgentReloadFlow：flow_patch 写库后由 AiChatDialog 触发 reload（同步 flowVersion）。
   *
   * <p>silentSaveProject 不在这里注册：本文件已有同名钩子（任务提交后立即保存编排），
   * 复用它即可，避免两个 effect 互相覆盖导致其中一个失效。</p>
   */
  useEffect(() => {
    if (typeof window === 'undefined') return
    const holder = window as unknown as {
      __lensCanvasAgentReloadFlow?: () => Promise<{ reloaded: boolean; newNodeIds: string[] }>
    }
    const previous = holder.__lensCanvasAgentReloadFlow
    holder.__lensCanvasAgentReloadFlow = reloadFlowForAgent
    return () => {
      // 恢复注册前状态，避免卸载/依赖变化时误删其它实例的句柄
      if (holder.__lensCanvasAgentReloadFlow === reloadFlowForAgent) {
        if (previous) holder.__lensCanvasAgentReloadFlow = previous
        else delete holder.__lensCanvasAgentReloadFlow
      }
    }
  }, [reloadFlowForAgent])

  // 同步画布作用域到 uiStore.currentFlow：AiChatDialog 的 canvas plan / reload / 会话 key 依赖它；
  // lens 画布没有 tapcanvas 项目概念，currentProject 保持空。
  useEffect(() => {
    if (!dramaId) return
    const flowKey = `${dramaId}:${episodeNum}`
    useUIStore.getState().setCurrentFlow({
      id: flowKey,
      name: $t('第{{episodeNum}}集', { episodeNum: episodeNum }),
      source: 'server',
      ownerType: null,
      ownerId: null,
    })
    return () => {
      // 卸载时清理画布作用域，避免 AiChatDialog 等组件残留指向已关闭画布
      const uiState = useUIStore.getState()
      if (String(uiState.currentFlow?.id || '') === flowKey) {
        uiState.setCurrentFlow({ id: null, name: $('未命名'), source: 'local', ownerType: null, ownerId: null })
      }
    }
  }, [dramaId, episodeNum])

  /** 整理画布：恢复默认打开时的投影布局（左下工具条「整理画布」按钮 / ⌥⌘F） */
  const arrangeLayout = useCallback(() => {
    const projection = lastProjectionRef.current
    if (!projection) return
    // 整理画布只重排布局，不能丢节点级编排/展示配置（模型选择、文本背景色）：
    // lastProjectionRef 是业务投影快照，不含 data.model / data.textBackgroundColor
    // （lens 业务表没有这些字段），直接整体 load 会把用户设置覆盖掉，
    // 这里只把当前 store 同 id 节点上的这些字段合回投影节点。
    const currentModelById = new Map<string, string>()
    const currentTextBackgroundById = new Map<string, string>()
    for (const node of useRFStore.getState().nodes) {
      const nodeData = node.data as { model?: unknown; textBackgroundColor?: unknown } | undefined
      const model = String(nodeData?.model ?? '').trim()
      if (model) currentModelById.set(node.id, model)
      const textBackgroundColor = String(nodeData?.textBackgroundColor ?? '').trim()
      if (textBackgroundColor) currentTextBackgroundById.set(node.id, textBackgroundColor)
    }
    const nodes = projection.nodes.map((node) => {
      const model = currentModelById.get(node.id)
      const textBackgroundColor = currentTextBackgroundById.get(node.id)
      if (!model && !textBackgroundColor) return node
      return {
        ...node,
        data: {
          ...(node.data as Record<string, unknown>),
          ...(model ? { model } : null),
          ...(textBackgroundColor ? { textBackgroundColor } : null),
        },
      }
    })
    load({ nodes, edges: projection.edges })
    window.setTimeout(() => { canvasApiRef.current?.fitView() }, 60)
  }, [load])

  /** 加载某集数据（投影节点 + 恢复编排） */
  const loadEpisode = useCallback(async (targetEpisode: number) => {
    if (!dramaId) return
    const key = `${dramaId}:${targetEpisode}`
    if (loadedForRef.current === key) return
    loadedForRef.current = key
    loadedLayoutMetaRef.current = null
    // 切换集后内容完全不同，清空上一次的保存签名：保证新集首次保存一定落库，
    // 避免新集内容恰好与上一集签名相同（如两集都是默认布局的空编排）而被误跳过。
    lastSavedSignatureRef.current = null
    setLoading(true)
    setError('')
    try {
      // 1. 拉 lens 业务数据
      const [storyboards, assets, script] = await Promise.all([
        listStoryboards(dramaId, targetEpisode),
        getEpisodeAssets(dramaId, targetEpisode),
        getScriptContent(dramaId, targetEpisode),
      ])
      // 2. 预加载分镜媒体宽高比（用于纵向布局按高度累计，防叠加），再投影成节点
      const shotAspects = await loadShotAspects(storyboards)
      const projected = buildCanvasNodes({ storyboards, assets, script, dramaId, shotAspects, showRefs })
      lastProjectionRef.current = projected
      // 3. 恢复编排（有 flow 则用 flow 的位置/连线，无则用投影默认布局）
      const flow = await getFlow(dramaId, targetEpisode)
      flowVersionRef.current = flow?.version ?? 0
      setFlowVersion(flowVersionRef.current)
      // 注入画布编排ID：自由节点提交任务时用它写 task_queue.scene_id 做归属隔离。
      // 无 flow（首次打开且未保存）时为 null，此时提交不传归属，不会写错归属。
      setLensCanvasFlowId(flow?.id ?? null)
      if (flow?.data) {
        try {
          const parsed = JSON.parse(flow.data) as { nodes?: Node[]; edges?: Edge[]; viewport?: { x: number; y: number; zoom: number }; layoutVersion?: number; arrangeDirection?: 'column' | 'flow'; shotGroupOn?: boolean }
          if (Array.isArray(parsed.nodes) && parsed.nodes.length > 0) {
            // 布局版本不一致：旧 flow 的绝对位置作废，改用最新投影布局（业务字段仍以投影快照为准）
            const useFlowLayout = parsed.layoutVersion === LAYOUT_VERSION
            // 记录保存时的排列方向与分组状态（与当前一致则沿用位置，不重排）
            if (parsed.arrangeDirection && typeof parsed.shotGroupOn === 'boolean') {
              loadedLayoutMetaRef.current = { direction: parsed.arrangeDirection, groupOn: parsed.shotGroupOn }
            }
            // 引用模式：flow 里只有编排 + entityId；业务展示字段用最新投影快照覆盖
            const projectedIds = new Set(projected.nodes.map((p) => p.id))
            const restored = parsed.nodes
              // 投影节点必须以最新投影为准：lens 侧分镜被重新拆分（软删旧分镜 + 全新 id）
              // 或角色被删除后，flow 里残留的旧节点必须丢弃，否则旧实体会作为幽灵节点
              // 复活并与新数据并存。自由节点没有 lens 实体身份，投影里必然不存在，需无条件保留。
              .filter((n) => (isLensProjectionNode(n) ? projectedIds.has(n.id) : true))
              .map((n) => {
                const fresh = projected.nodes.find((p) => p.id === n.id)
                if (!fresh) return n
                const nData = n.data as Record<string, unknown>
                const freshData = fresh.data as Record<string, unknown>
                // 业务展示字段以最新投影快照为准；引用行开关（showRefs）是编排 UI 状态，以 flow 为准避免被覆盖丢失
                // 节点尺寸例外：用户拖拽调整过的宽高必须保留（以 flow 为准），
                // 否则每次刷新都会被投影默认值（384x250）重置，导致与衍生节点视觉不一致
                const merged = {
                  ...n,
                  data: {
                    ...nData,
                    ...freshData,
                    ...(typeof nData.nodeWidth === 'number' ? { nodeWidth: nData.nodeWidth } : null),
                    ...(typeof nData.nodeHeight === 'number' ? { nodeHeight: nData.nodeHeight } : null),
                    showRefs: typeof nData.showRefs === 'boolean' ? nData.showRefs : Boolean(freshData.showRefs),
                  },
                }
                // 布局版本不一致：位置与节点类型都以最新投影为准（如 asset 节点类型变化）
                return useFlowLayout ? merged : { ...merged, type: fresh.type, position: fresh.position }
              })
            // 投影里新增、但旧 flow 里还不存在的节点（新角色/场景/道具、新分镜）必须补进画布，
            // 否则按旧 flow 恢复时这些新资产会永久不显示（历史表现：侧边新增道具后画布始终看不到）。
            const restoredIds = new Set(restored.map((n) => n.id))
            const appendedFromProjection = projected.nodes.filter(
              (p) => isLensProjectionNode(p) && !restoredIds.has(p.id),
            )
            if (appendedFromProjection.length > 0) {
              restored.push(...appendedFromProjection)
            }
            // 同步顶部「引用」开关状态（与恢复出的分镜节点一致）
            const restoredShot = restored.find((nd) => nd.type === 'lensShot')
            if (restoredShot) {
              setShowRefs(Boolean((restoredShot.data as Record<string, unknown>)?.showRefs))
            }
            // 连线恢复口径：
            // - flow 只持久化自由边（投影引用边由业务投影重建），因此布局版本一致时
            //   restoredEdges = flow 自由边 + 最新投影引用边（按 source/target/handle 去重）；
            // - 布局版本不一致时直接用最新投影布局的连线。
            // 历史 flow 里可能残留投影旧边（或曾因 reload 丢边被写坏），这里都统一以最新投影为准。
            const projectionNodeIds = collectLensProjectionNodeIds([
              ...projected.nodes,
              ...(Array.isArray(parsed.nodes) ? parsed.nodes : []),
            ])
            const flowEdges = Array.isArray(parsed.edges) ? parsed.edges : []
            const flowFreeEdges = flowEdges.filter((edge) => !isLensProjectionEdge(edge, projectionNodeIds))
            const restoredEdges = useFlowLayout
              ? dedupeLensEdges([...flowFreeEdges, ...projected.edges])
              : projected.edges
            load({ nodes: normalizeImageNodeSize(reviveInterfaceErrorNodes(restored)), edges: restoredEdges })
            if (parsed.viewport) {
              const vp = parsed.viewport
              window.setTimeout(() => { canvasApiRef.current?.setViewport(vp) }, 0)
            }
            return
          }
        } catch {
          // flow data 损坏：用默认投影（错误已在 getFlow 阶段捕获过，这里走兜底布局）
        }
      }
      load({ nodes: normalizeImageNodeSize(projected.nodes), edges: projected.edges })
    } catch (err) {
      const msg = err instanceof Error ? err.message : $('加载失败')
      setError($t('画布加载失败：{{msg}}（可刷新重试或返回分镜板）', { msg: msg }))
    } finally {
      setLoading(false)
      // 刷新后延迟建立「已保存」签名基准：此时布局重排与 viewport 恢复已完成，
      // 基准准确后 30s 的自动保存会因签名相同而跳过，不再每次刷新都白写一次库。
      // 5s 窗口内刷新/关闭页面也不保存（见 visibilitychange 守卫）。
      pendingInitialSignatureRef.current = true
      window.setTimeout(() => {
        if (!pendingInitialSignatureRef.current) return
        try {
          const state = useRFStore.getState()
          const viewport = canvasApiRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 }
          const { signature } = buildFlowSignature({
            nodes: state.nodes,
            edges: state.edges,
            viewport,
            arrangeDirection: shotArrange,
            shotGroupOn,
          })
          lastSavedSignatureRef.current = signature
        } catch {
          // 基准建立失败只影响「少存一次」，不影响功能
        }
        pendingInitialSignatureRef.current = false
      }, 5000)
    }
  }, [dramaId, load, buildFlowSignature, shotArrange, shotGroupOn])

  // 加载集列表（选集下拉）
  useEffect(() => {
    if (!dramaId) { setError($('缺少 dramaId 参数')); setLoading(false); return }
    listEpisodes(dramaId).then(setEpisodes).catch(() => setEpisodes([]))
  }, [dramaId])

  // 查询「查看参数」权限（仅管理员可见该按钮，与 lens 分镜板同口径）。
  // 失败时保持 false（不静默放行），属敏感能力。
  useEffect(() => {
    let alive = true
    canViewTaskParams()
      .then((ok) => { if (alive) setCanViewParams(ok) })
      .catch(() => { if (alive) setCanViewParams(false) })
    return () => { alive = false }
  }, [])

  // 画布入口配置（提示词设置-画布配置）：控制右下角「展开AI对话」气泡显隐
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const config = await getCanvasEntryConfig()
        if (alive && config) {
          setAiChatEntryVisible(config.agentChatEntryVisible)
          setSkillMarketEntryVisible(config.skillMarketEntryVisible)
        }
      } catch (error) {
        // 读取失败保持默认显示，避免配置接口异常导致对话入口意外消失
        console.warn('[lens-canvas] 读取画布入口配置失败，AI 对话入口按默认显示', error)
      }
    })()
    return () => { alive = false }
  }, [])

  // 选集加载
  useEffect(() => { void loadEpisode(episodeNum) }, [episodeNum, loadEpisode])

  // 若保存的 flow 就是当前方向与分组状态，则沿用保存的位置（记住用户调整），不重新排列；
  // 但父子分组（分身/子场景）是数据固有结构，仍需确保成组，否则从 flow 恢复时不会出现分组框。
  useEffect(() => {
    // 点「排列」按钮时 onShotArrangeChange 已立即整理过，这里消费标记并跳过：
    // 否则同一份 shotArrange 会触发两轮 ungroup/regroup，节点选中工具栏会连续闪多次。
    const arrangeFromButton = arrangeFromButtonRef.current
    arrangeFromButtonRef.current = false
    if (loading) return
    if (arrangeFromButton) return
    const meta = loadedLayoutMetaRef.current
    if (meta && meta.direction === shotArrange && meta.groupOn === shotGroupOn) {
      const timer = window.setTimeout(() => { applyParentChildGroups() }, 200)
      return () => window.clearTimeout(timer)
    }
    const timer = window.setTimeout(() => {
      arrangeByDirection(shotArrange)
    }, 120)
    return () => window.clearTimeout(timer)
  }, [shotGroupOn, shotArrange, loading, arrangeByDirection, applyParentChildGroups])

  // 编排自动保存（debounce 30s：任务进度/日志会频繁更新节点，间隔过短会反复写库；
  // 新建节点、切集、页面切后台都有独立的立即保存兜底）
  useEffect(() => {
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
    if (loading || loadedForRef.current !== `${dramaId}:${episodeNum}`) return
    saveTimerRef.current = setTimeout(() => {
      const state = useRFStore.getState()
      // 刷新后的首次自动保存：只记录当前签名作为「已保存」基准，不写库，
      // 避免每次刷新都无意义地保存一次
      if (pendingInitialSignatureRef.current) {
        pendingInitialSignatureRef.current = false
        const viewport = canvasApiRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 }
        const { signature } = buildFlowSignature({
          nodes: state.nodes,
          edges: state.edges,
          viewport,
          arrangeDirection: shotArrange,
          shotGroupOn,
        })
        lastSavedSignatureRef.current = signature
        return
      }
      void saveNow(episodeNum, { nodes: state.nodes, edges: state.edges })
    }, 30000)
    return () => {
      if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
    }
  }, [nodes, edges, loading, episodeNum, dramaId, saveNow, buildFlowSignature, shotArrange, shotGroupOn])

  /**
   * 任务提交后立即保存编排：runner 提交任务后会调用 window.silentSaveProject 立即落库
   * （TapCanvas 宿主在 App shell 里挂载该钩子），Lens 画布没有这个宿主壳，此前钩子不存在，
   * 导致任务提交后若在自动保存 debounce 内刷新，flow 里还没有 imageTaskId / canvasNodeAssetId，
   * 刷新后无法接续任务（任务结果丢失）。
   *
   * <p>这里补一个同名钩子：仅在当前集编排已加载完成时保存，避免把空画布或上一集的内容写错集。
   */
  useEffect(() => {
    if (typeof window === 'undefined') return
    const win = window as unknown as { silentSaveProject?: () => Promise<boolean> | void }
    // 必须把 saveNow 的 Promise return 出去：canvas plan 路径要 await 落库后再 autoRun，
    // 否则首次无 flow 时任务归属（flowId / canvasNodeAssetId）会缺失。
    const saver = (): Promise<boolean> | void => {
      if (loading) return
      if (loadedForRef.current !== `${dramaId}:${episodeNum}`) return
      return saveNow(episodeNum, {
        nodes: useRFStore.getState().nodes,
        edges: useRFStore.getState().edges,
      })
    }
    win.silentSaveProject = saver
    return () => {
      if (win.silentSaveProject === saver) delete win.silentSaveProject
    }
  }, [dramaId, episodeNum, loading, saveNow])


  /**
   * AI 对话回复资产自动加入画布：AiChatDialog（lens 模式）识别回复里的图片/视频 URL 后调用，
   * 这里负责新建自由节点、按 URL 去重、保存 flow 并回传实际新增数量（重复 URL 不重复添加）。
   */
  useEffect(() => {
    if (typeof window === 'undefined') return
    /** AI 回复资产输入（与 AiChatDialog 的 AssistantAsset 对齐，只取必要字段） */
    type AssistantAssetInput = { title?: string; url: string; mediaType?: 'image' | 'video' }
    /** 加入结果 */
    type AddAssetsResult = { added: number }
    const win = window as unknown as {
      __lensCanvasAddAssistantAssets?: (assets: AssistantAssetInput[]) => Promise<AddAssetsResult>
    }
    /**
     * 收集画布已有媒体 URL（用于去重，避免同一资产被多次加入）。
     *
     * @param nodes 当前画布节点
     * @returns 已存在的媒体 URL 集合
     */
    const collectMediaUrls = (nodes: Node[]): Set<string> => {
      const urls = new Set<string>()
      const push = (value: unknown): void => {
        const url = String(value || '').trim()
        if (url) urls.add(url)
      }
      for (const node of nodes) {
        const data = (node.data || {}) as Record<string, unknown>
        push(data.imageUrl)
        push(data.videoUrl)
        push(data.sourceUrl)
        push(data.selectedImageUrl)
        for (const key of ['imageResults', 'videoResults']) {
          const results = data[key]
          if (!Array.isArray(results)) continue
          for (const item of results) {
            if (item && typeof item === 'object') push((item as { url?: unknown }).url)
          }
        }
      }
      return urls
    }
    /**
     * 把 AI 回复资产加入画布并保存 flow。
     *
     * @param assets 回复中提取的媒体资产
     * @returns 实际新增节点数
     */
    const addAssets = async (assets: AssistantAssetInput[]): Promise<AddAssetsResult> => {
      if (loading || loadedForRef.current !== `${dramaId}:${episodeNum}`) return { added: 0 }
      const store = useRFStore.getState()
      const existingUrls = collectMediaUrls(store.nodes)
      // 落点：画布已有节点最右侧一列，避免覆盖用户内容
      const maxX = store.nodes.reduce((acc, node) => Math.max(acc, node.position?.x ?? 0), 0)
      const yValues = store.nodes.map((node) => node.position?.y ?? 0)
      const baseY = yValues.length > 0 ? Math.min(...yValues) : 0
      const created: Node[] = []
      let index = 0
      for (const asset of Array.isArray(assets) ? assets : []) {
        const url = String(asset?.url || '').trim()
        if (!url || existingUrls.has(url)) continue
        existingUrls.add(url)
        const mediaType = asset.mediaType === 'video' ? 'video' : 'image'
        const title = String(asset.title || '').trim() || `AI${mediaType === 'video' ? $('视频') : $('图片')}-${index + 1}`
        created.push({
          id: `ai-reply-${mediaType}-${Date.now()}-${index}`,
          type: 'taskNode',
          position: { x: maxX + 420, y: baseY + index * 320 },
          data: {
            label: title,
            kind: mediaType,
            status: 'success',
            source: 'ai_chat_reply_asset',
            ...(mediaType === 'video' ? { videoUrl: url } : { imageUrl: url }),
          },
        })
        index += 1
      }
      if (created.length === 0) return { added: 0 }
      const nextNodes = [...store.nodes, ...created]
      useRFStore.setState({ nodes: nextNodes })
      // 立即落库：与普通自由节点一视同仁，刷新后仍保留；保存失败不回滚节点（节点仍在，等待下一次自动保存）
      try {
        await saveNow(episodeNum, { nodes: nextNodes, edges: store.edges })
      } catch (error) {
        console.warn('[lens-canvas] AI 回复资产保存画布失败', error)
      }
      return { added: created.length }
    }
    win.__lensCanvasAddAssistantAssets = addAssets
    return () => {
      if (win.__lensCanvasAddAssistantAssets === addAssets) delete win.__lensCanvasAddAssistantAssets
    }
  }, [dramaId, episodeNum, loading, saveNow])

  /**
   * 页面切到后台立即保存：自动保存间隔拉长到 15s 后，直接关闭标签页可能丢失
   * 最近改动（拖拽位置、提示词编辑等）。visibilitychange 比 beforeunload 可靠，
   * 页面隐藏时异步请求通常能完成。
   */
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'hidden') return
      if (loading) return
      if (loadedForRef.current !== `${dramaId}:${episodeNum}`) return
      // 基准还没建立（刚加载完）时直接跳过：刷新/关闭页面不应触发保存
      if (pendingInitialSignatureRef.current) return
      // 刷新/关闭页面同样会触发 hidden，若内容没变不能白发一次保存请求
      const state = useRFStore.getState()
      const viewport = canvasApiRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 }
      const { signature } = buildFlowSignature({
        nodes: state.nodes,
        edges: state.edges,
        viewport,
        arrangeDirection: shotArrange,
        shotGroupOn,
      })
      if (signature === lastSavedSignatureRef.current) return
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      void saveNow(episodeNum, { nodes: state.nodes, edges: state.edges })
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [loading, episodeNum, dramaId, saveNow, buildFlowSignature, shotArrange, shotGroupOn])

  /**
   * 新建节点立即落库：自动保存是 debounce，用户新建节点（尤其还没生成图）
   * 后 3 秒内刷新会直接丢失。这里监听「纯新增」（节点集合多了 id、没有删除），
   * 立即保存一次；切集/重投影会伴随大量 id 变化，不触发。
   */
  const prevNodeIdSetRef = useRef<Set<string> | null>(null)
  // 加载完成后短暂冷却：加载期间与紧随其后的布局重排/分组会新增节点，
  // 这些不是用户操作，不能触发「新建节点立即保存」
  const nodeIdSetArmedAtRef = useRef(0)
  useEffect(() => {
    if (loading) {
      prevNodeIdSetRef.current = null
      nodeIdSetArmedAtRef.current = Date.now() + 2000
      return
    }
    const currentNodes = useRFStore.getState().nodes
    const idSet = new Set(currentNodes.map((node) => node.id))
    const prevIdSet = prevNodeIdSetRef.current
    prevNodeIdSetRef.current = idSet
    if (!prevIdSet || prevIdSet.size === 0) return
    if (Date.now() < nodeIdSetArmedAtRef.current) return
    let hasAdded = false
    let hasRemoved = false
    idSet.forEach((id) => { if (!prevIdSet.has(id)) hasAdded = true })
    prevIdSet.forEach((id) => { if (!idSet.has(id)) hasRemoved = true })
    if (!hasAdded || hasRemoved) return
    if (loading) return
    if (loadedForRef.current !== `${dramaId}:${episodeNum}`) return
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    void saveNow(episodeNum, { nodes: currentNodes, edges: useRFStore.getState().edges })
  }, [nodes.length, loading, episodeNum, dramaId, saveNow])

  const episodeOptions = episodes.map((e) => ({
    value: String(e.episodeNumber),
    label: $t('第{{episodeNumber}}集{{title}}', { episodeNumber: e.episodeNumber, title: e.title ? ` · ${e.title}` : '' }),
  }))

  /**
   * 按节点组装「任务结果」查询目标。
   *
   * <p>数据来源按节点类型区分（后端接口/表都不同）：
   * 分镜走 storyboardTask；角色/场景/道具走各自业务实体；
   * 画布自由节点（含局部修改/打光/角度等衍生节点）按画布flowId + 节点数字ID 查询。
   * 取不到必要标识时返回 null（不静默降级查全量，避免展示错误结果）。
   */
  const resolveTaskResultTarget = useCallback((nodeId: string): TaskResultTarget | null => {
    const node = useRFStore.getState().nodes.find((n) => n.id === nodeId)
    if (!node) return null
    const data = (node.data || {}) as Record<string, unknown>
    const entityId = data.entityId === undefined || data.entityId === null ? '' : String(data.entityId).trim()

    // 分镜节点：按 storyboardId 查生视频任务
    if (node.type === 'lensShot') {
      if (!entityId) return null
      return {
        nodeId,
        title: $t('分镜{{storyboardOrder}}', { storyboardOrder: String(data.storyboardOrder ?? '-') }),
        kind: 'storyboard',
        dramaId,
        storyboardId: entityId,
      }
    }

    // 业务资产节点（角色/场景/道具）：entityId 即 lens_role.id / lens_asset_image.id
    const assetCategory = Number(data.assetCategory)
    if (entityId && (assetCategory === 1 || assetCategory === 2 || assetCategory === 3)) {
      // assetCategory: 1=角色 2=场景 3=道具（对齐 lens_asset_relation.asset_category）
      const kind: TaskResultTarget['kind'] =
        assetCategory === 1 ? 'role' : assetCategory === 2 ? 'scene' : 'prop'
      return {
        nodeId,
        title: String(data.label || entityId),
        kind,
        dramaId,
        entityId,
      }
    }

    // 画布自由节点（含局部修改/打光/角度等衍生节点）：没有业务实体ID，
    // 任务归属是 flowId(scene_id) + 节点数字ID(asset_id)，与节点内嵌任务面板同一口径。
    // 这类节点确实能查到自己的任务，不能因为拿不到 entityId 就提示「没有有效业务资产ID」。
    const canvasNodeAssetId = readCanvasNodeAssetId(data)
    const flowId = getLensCanvasFlowId()
    if (canvasNodeAssetId !== null && flowId !== undefined) {
      const label =
        (typeof data.label === 'string' && data.label.trim()) ||
        (typeof data.title === 'string' && data.title.trim()) ||
        $('画布节点')
      return {
        nodeId,
        title: label,
        kind: 'canvas',
        dramaId,
        canvasFlowId: flowId,
        canvasNodeAssetId,
        nodeCreatedAt: typeof data.nodeCreatedAt === 'string' ? data.nodeCreatedAt : undefined,
      }
    }

    // 连画布任务归属都没有（未分配节点数字ID / 尚无 flow）：显式提示，禁止降级查全量任务。
    return null
  }, [dramaId])

  /**
   * 点节点上的「任务结果」入口时调用。
   *
   * <p>按节点类型组装查询目标后打开抽屉；取不到归属信息时不静默降级（不查全量），
   * 而是提示用户该节点缺少有效业务资产ID。
   */
  const handleOpenTaskResult = useCallback(
    (nodeId: string) => {
      const target = resolveTaskResultTarget(nodeId)
      if (!target) {
        toast($('该节点没有有效的业务资产ID，暂不支持任务列表'))
        return
      }
      setTaskResultTarget(target)
    },
    [resolveTaskResultTarget],
  )

  /**
   * 「采纳结果」落库成功后的节点级刷新。
   *
   * <p>为什么不调 loadEpisode：LensCanvasApp 的 loadEpisode 有幂等守卫
   * （loadedForRef 命中同一 `dramaId:episode` 直接 return），同一集再调不会真正刷新。
   * 因此这里用画布 store 的 {@link useRFStore} updateNodeData 就地回写该节点的
   * selectedImageUrl / selectFileType —— 与 Lens 投影时写入节点 data 的字段完全一致，
   * 不新增平行刷新链路（分镜节点的 selectedImageUrl/selectFileType 就是它的选中结果）。
   */
  const handleAdoptResult = useCallback(
    (payload: TaskResultAdoptedPayload) => {
      const store = useRFStore.getState()
      const node = store.nodes.find((item) => item.id === payload.nodeId)
      const data = (node?.data || {}) as Record<string, unknown>
      /**
       * 画布自由节点（含角度/打光等衍生节点）的「采纳」是把结果设为本节点当前主图。
       * 这类节点没有分镜也没有业务实体，改写的是节点自身的图片字段：
       * 命中已有结果则只切主图下标，未命中则追加为新结果，与节点自身生图写入的结构保持一致。
       */
      if (payload.storyboardId === CANVAS_ADOPT_TARGET_ID) {
        const previous = Array.isArray(data.imageResults)
          ? (data.imageResults as Array<Record<string, unknown>>)
          : []
        const results = previous.map((item) => ({ ...item }))
        let index = results.findIndex((item) => String(item?.url || '') === payload.resultUrl)
        if (index < 0) {
          index = results.length
          results.push({ url: payload.resultUrl })
        }
        store.updateNodeData(payload.nodeId, {
          imageResults: results,
          imageUrl: payload.resultUrl,
          imagePrimaryIndex: index,
        })
        return
      }
      store.updateNodeData(payload.nodeId, {
        selectedImageUrl: payload.resultUrl,
        // 0=图 1=视频，与 lens_storyboard.select_file_type 同口径
        selectFileType: payload.resultType === 'video' ? 1 : 0,
      })
    },
    [],
  )

  /** 打开资产库弹窗（管理模式） */
  const openAssetLibrary = useCallback(() => {
    setAssetLibraryMode('manage')
    setAssetLibraryOpened(true)
  }, [])

  /** 打开资产库弹窗（选择模式，用于右键菜单"添加资产"） */
  const openAssetLibraryForSelect = useCallback(() => {
    setAssetLibraryMode('select')
    setAssetLibraryOpened(true)
  }, [])

  /**
   * 画布顶部「生成全部资产」：只提交画布中当前没有资产图的角色/场景/道具节点。
   *
   * <p>策略：同一父级下的子节点必须等父级生成完成后再提交（子节点用父图作参考图；
   * 父→子派生连线已由投影布局建立，单节点生成链路会自动收集父节点图）；
   * 不同父级/无父子关系可并发，并发度 ≤3。已有图的节点跳过并计入汇总。</p>
   */
  const handleGenerateAllAssets = useCallback(async () => {
    if (batchGeneratingRef.current) return
    if (!dramaId) {
      toast($('缺少剧ID，无法查询资产表'), 'warning')
      return
    }
    // 有无资产图一律以资产表为准（lens_asset_image / lens_role.threeImg），
    // 节点 data.imageUrl 只是投影快照，不能作为跳过判定依据。
    const assetImageMap = new Map<string, string>()
    // 资产表中的父级关系（角色分身 parent_id / 子场景 parent_id），用于父子串行调度
    const assetParentIdMap = new Map<string, string>()
    try {
      const enrichedAssets = await getEpisodeAssets(dramaId, episodeNum)
      for (const asset of enrichedAssets) {
        const category = Number(asset.assetCategory)
        if (category !== 1 && category !== 2 && category !== 3) continue
        const entityId = String(asset.assetId || asset.roleId || '').trim()
        if (!entityId) continue
        const imageUrl = category === 1
          ? String(asset.threeImg || '').trim()
          : String(asset.imgUrl || '').trim()
        assetImageMap.set(`${category}:${entityId}`, imageUrl)
        const parentId = String(asset.parentId || '').trim()
        if (parentId && (category === 1 || category === 2)) {
          assetParentIdMap.set(`${category}:${entityId}`, parentId)
        }
      }
    } catch (error) {
      toast($t('查询资产表失败：{{value}}', { value: error instanceof Error ? error.message : $('未知错误') }), 'error')
      return
    }
    const allNodes = useRFStore.getState().nodes
    const assetNodes: LensAssetBatchNode[] = []
    const pendingNodes: LensAssetBatchNode[] = []
    for (const node of allNodes) {
      const assetNode = readAssetBatchNode(node)
      if (!assetNode) continue
      assetNodes.push(assetNode)
      const tableImage = assetImageMap.get(`${assetNode.category}:${assetNode.entityId}`) || ''
      if (!tableImage) pendingNodes.push(assetNode)
    }
    const skippedCount = assetNodes.length - pendingNodes.length
    if (assetNodes.length === 0) {
      toast($('画布中没有角色/场景/道具资产节点'), 'warning')
      return
    }
    if (pendingNodes.length === 0) {
      toast($t('画布中 {{count}} 个资产节点都已有资产图，无需生成', { count: assetNodes.length }), 'info')
      return
    }
    const confirmed = await confirmCanvasAction({
      title: $('生成全部资产'),
      message: $(`只生成本集画布中没有资产图的角色/场景/道具（以资产表为准）：\n`)
        + $t('• 资产节点共 {{count}} 个，已有资产图的 {{skippedCount}} 个会自动跳过，本次提交 {{count2}} 个\n', { count: assetNodes.length, skippedCount: skippedCount, count2: pendingNodes.length })
        + $('• 子角色/子场景会参考父级资产图；同一父级下等父级生成完成后才提交（父级串行、同级并发）\n')
        + $('• 生成会消耗积分，请确认'),
      confirmText: $t('开始生成（{{count}} 个）', { count: pendingNodes.length }),
    })
    if (!confirmed) return
    batchGeneratingRef.current = true
    setBatchGenerating(true)
    setBatchModalOpened(true)
    setBatchTotal(pendingNodes.length)
    setBatchFinished(0)
    setBatchSkipped(skippedCount)
    setBatchSuccess(0)
    setBatchFailed(0)
    setBatchCurrentLabel('')
    setBatchFailedNames([])
    const pendingById = new Map<string, LensAssetBatchNode>()
    pendingNodes.forEach((node) => pendingById.set(node.id, node))
    const failedIds = new Set<string>()
    // 父级依赖：以资产表 parent_id 为准，仅当父节点也在本次待生成集合里时才需要等待
    const parentDeps = new Map<string, string>()
    for (const node of pendingNodes) {
      const parentEntityId = assetParentIdMap.get(`${node.category}:${node.entityId}`) || ''
      if (!parentEntityId) continue
      const parentId = `${readAssetNodePrefix(node.category)}-${parentEntityId}`
      if (pendingById.has(parentId)) parentDeps.set(node.id, parentId)
    }
    let successCount = 0
    let failedCount = 0
    const failedNames: string[] = []
    const markFailed = (node: LensAssetBatchNode, reason: string) => {
      failedIds.add(node.id)
      failedCount += 1
      failedNames.push(`${node.label}（${reason}）`)
      setBatchFailed(failedCount)
      setBatchFinished((prev) => prev + 1)
      setBatchFailedNames([...failedNames])
    }
    const runOne = async (node: LensAssetBatchNode) => {
      setBatchCurrentLabel(node.label)
      // 子角色/子场景参考父图：正常情况下投影已建「父→子派生连线」，生成链路会自动收集；
      // 若连线缺失（历史 flow/表格新建资产），这里显式把父节点当前资产图注入子节点参考图，
      // 保证「子级必须参考父级图」这一约束不被连线数据缺失破坏；生成后恢复原 referenceImages。
      let restoreReferenceImages: (() => void) | null = null
      const parentEntityId = assetParentIdMap.get(`${node.category}:${node.entityId}`) || ''
      if (parentEntityId && (node.category === 1 || node.category === 2)) {
        const parentNodeId = `${readAssetNodePrefix(node.category)}-${parentEntityId}`
        const snapshot = useRFStore.getState()
        const parentNode = snapshot.nodes.find((item) => item.id === parentNodeId)
        const parentImage = parentNode ? readAssetNodeImageUrl(parentNode.data) : ''
        const hasDerivedEdge = snapshot.edges.some((edge) => edge.source === parentNodeId && edge.target === node.id)
        if (parentImage && !hasDerivedEdge) {
          const childData = (snapshot.nodes.find((item) => item.id === node.id)?.data || {}) as Record<string, unknown>
          const previousReferenceImages = childData.referenceImages
          const mergedReferences = Array.from(new Set([
            parentImage,
            ...(Array.isArray(previousReferenceImages) ? previousReferenceImages.map((item) => String(item || '').trim()).filter(Boolean) : []),
          ]))
          useRFStore.getState().updateNodeData(node.id, { referenceImages: mergedReferences })
          restoreReferenceImages = () => {
            useRFStore.getState().updateNodeData(node.id, {
              referenceImages: Array.isArray(previousReferenceImages)
                ? previousReferenceImages.map((item) => String(item || '').trim()).filter(Boolean)
                : [],
            })
          }
        }
      }
      try {
        await runNodeRemote(node.id, useRFStore.getState, useRFStore.setState)
        const after = useRFStore.getState().nodes.find((item) => item.id === node.id)
        if (!after || !readAssetNodeImageUrl(after.data)) {
          markFailed(node, $('未产出资产图'))
          return
        }
        successCount += 1
        setBatchSuccess(successCount)
        setBatchFinished((prev) => prev + 1)
      } catch (error) {
        markFailed(node, error instanceof Error ? error.message : $('生成失败'))
      } finally {
        if (restoreReferenceImages) restoreReferenceImages()
      }
    }
    const runConcurrent = async (ids: string[], limit: number) => {
      let cursor = 0
      const workerCount = Math.max(1, Math.min(limit, ids.length))
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < ids.length) {
          const currentIndex = cursor
          cursor += 1
          const node = pendingById.get(ids[currentIndex])
          if (node) await runOne(node)
        }
      })
      await Promise.all(workers)
    }
    try {
      const remaining = new Set<string>(pendingNodes.map((node) => node.id))
      while (remaining.size > 0) {
        const ready: string[] = []
        for (const id of Array.from(remaining)) {
          const parentId = parentDeps.get(id)
          if (!parentId) {
            ready.push(id)
            continue
          }
          if (remaining.has(parentId)) continue
          if (failedIds.has(parentId)) {
            remaining.delete(id)
            const node = pendingById.get(id)
            if (node) markFailed(node, $('父级生成失败，已跳过'))
            continue
          }
          ready.push(id)
        }
        if (ready.length === 0) break
        await runConcurrent(ready, 3)
        ready.forEach((id) => remaining.delete(id))
      }
      // 兜底：依赖成环/父级一直未完成时，剩余节点显式记失败，不静默丢弃
      remaining.forEach((id) => {
        const node = pendingById.get(id)
        if (node) markFailed(node, $('父级未完成，已跳过'))
      })
    } finally {
      batchGeneratingRef.current = false
      setBatchGenerating(false)
      setBatchCurrentLabel('')
    }
    const summary = $t('生成全部资产完成：成功 {{successCount}}，失败 {{failedCount}}，跳过（已有图）{{skippedCount}}', { successCount: successCount, failedCount: failedCount, skippedCount: skippedCount })
    toast(summary, failedCount > 0 ? 'warning' : 'success')
  }, [])


  /**
   * 从资产库选择资产后，导入画布变成资产图节点。
   *
   * <p><b>复用投影节点口径</b>：节点 id、尺寸、data 字段与 {@link projectLensNodes}
   * 生成的资产节点完全一致（`role-{id}` / `scene-{id}` / `prop-{id}`，以及
   * entityId/assetCategory/imageUrl/nodeWidth/nodeHeight），这样：
   * <ol>
   *   <li>同一资产重复添加时命中相同 id，不会在画布上出现两份；</li>
   *   <li>节点仍可参与生图、任务查询与分镜引用，功能与投影节点同源；</li>
   *   <li>flow 只保存节点身份与位置，资产数据仍以 Lens 业务表为唯一来源。</li>
   * </ol>
   *
   * <p><b>放置位置</b>：以画布可视区中心为新节点落点，用户添加后立刻能看到，
   * 不需要手动平移画布去找。
   */
  const handleSelectAsset = useCallback((asset: ReferenceAsset) => {
    const prefix = asset.category === ReferenceCategory.Role ? 'role' : asset.category === ReferenceCategory.Scene ? 'scene' : 'prop'
    const nodeId = `${prefix}-${asset.id}`
    const store = useRFStore.getState()
    if (store.nodes.some((node) => node.id === nodeId)) {
      // 已存在则选中并提示，避免重复添加产生同名节点
      useRFStore.setState({
        nodes: store.nodes.map((node) => ({ ...node, selected: node.id === nodeId })),
      })
      toast($t('画布已存在该资产：{{name}}', { name: asset.name }))
      setAssetLibraryOpened(false)
      return
    }
    // 视口中心换算成画布坐标：父级不在画布上时作为新节点落点
    const viewport = canvasApiRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 }
    const centerX = (-viewport.x + window.innerWidth / 2) / viewport.zoom
    const centerY = (-viewport.y + window.innerHeight / 2) / viewport.zoom

    /**
     * 子造型/子场景的落点：紧邻父级右侧、与父级同一行。
     *
     * <p><b>为什么不能放视口中心</b>：同一父级的全部子级由 {@link applyParentChildGroups}
     * 收进同一个分组框，组框按「组内节点的实际包围盒」计算。若新子造型落在视口中心、
     * 而父级在画布另一侧，组框会被拉成横跨整块画布的巨型空框，已有子造型也会被甩出视野。
     * 因此优先排在父级右侧的空位，与 {@link projectLensNodes} 的「父级下一排逐个向右」布局一致。
     *
     * @param parentId 父级实体ID
     * @param siblingCount 该父级当前已有的子级数量（用于横向错位，避免与已有子级重叠）
     * @returns 画布坐标
     */
    const resolveChildPosition = (parentId: string, siblingCount: number): { x: number; y: number } => {
      const parentNode = useRFStore.getState().nodes.find((node) => node.id === `${prefix}-${parentId}`)
      if (!parentNode) return { x: centerX - LENS_ASSET_NODE_WIDTH / 2, y: centerY - LENS_ASSET_MEDIA_HEIGHT / 2 }
      // 父级右侧一个节点宽度 + 间距起步，已有子级依次向右排开
      return {
        x: parentNode.position.x + (siblingCount + 1) * (LENS_ASSET_NODE_WIDTH + CHILD_NODE_GAP_X),
        y: parentNode.position.y,
      }
    }

    /**
     * 构造资产节点数据。
     *
     * <p>字段与 {@link projectLensNodes} 投影节点完全一致，其中 **parentEntityId 最关键**：
     * 子造型/子场景只有带该字段才会被 {@link applyParentChildGroups} 收进
     * 「父角色 · 分身」分组框，缺了它就会散落在画布上、不进入子角色编辑组。
     *
     * @param entityId 实体ID
     * @param parentId 父级实体ID（子资产才有）
     * @param imgUrl   图片地址
     * @param variantName 子造型/子场景名称
     * @param position 落点
     */
    const buildAssetNode = (
      entityId: string,
      parentId: string | undefined,
      imgUrl: string,
      variantName?: string,
      position?: { x: number; y: number },
    ): Node => ({
      id: `${prefix}-${entityId}`,
      type: 'taskNode',
      position: position ?? { x: centerX - LENS_ASSET_NODE_WIDTH / 2, y: centerY - LENS_ASSET_MEDIA_HEIGHT / 2 },
      data: {
        label: asset.name,
        kind: 'image',
        // 与投影节点同标记：重开画布时按业务快照重投影，不会重复建节点
        source: 'lens_projection',
        sourceProjectId: dramaId,
        entityId,
        assetCategory: asset.category,
        imageUrl: imgUrl,
        nodeWidth: LENS_ASSET_NODE_WIDTH,
        nodeHeight: LENS_ASSET_MEDIA_HEIGHT,
        ...(variantName ? { cloneName: variantName, variantName } : {}),
        // 子级必须写 parentEntityId，否则不会编入子角色/子场景分组框
        ...(parentId ? { parentEntityId: parentId } : {}),
      },
    })

    const parentId = String(asset.parentId ?? '').trim()
    // 该父级当前已有的子级数量：决定新子级横向排在第几个位置
    const siblingCount = parentId
      ? store.nodes.filter((node) => String((node.data as { parentEntityId?: string })?.parentEntityId ?? '') === parentId).length
      : 0
    const childPosition = parentId ? resolveChildPosition(parentId, siblingCount) : undefined
    const childNode = buildAssetNode(asset.id, parentId || undefined, asset.imgUrl || '', asset.variantName, childPosition)
    const parentMissing = Boolean(parentId) && !store.nodes.some((node) => node.id === `${prefix}-${parentId}`)

    /** 落地节点并触发编组（父节点已就位后才编组，否则分组框缺父级标题） */
    const commit = (extraNodes: Node[]) => {
      useRFStore.setState({ nodes: [...useRFStore.getState().nodes, ...extraNodes] })
      setAssetLibraryOpened(false)
      toast($t('已添加资产：{{name}}', { name: asset.name }))
      // 新增子级后重新编组：让新节点立即进入对应的「父角色 · 分身」分组框，
      // 延迟一拍等节点完成首次渲染（组框尺寸依赖节点实测宽高）。
      if (parentId) {
        window.setTimeout(() => {
          applyParentChildGroups()
          // 重编后再把组内子级按横向排好：新增节点与既有子级的初始落点可能疏密不一，
          // 统一重排后同一父级的全部子造型才会等距排在同一行，符合「同一角色所有子造型同组」的预期。
          const groupId = useRFStore.getState().nodes.find(
            (node) => node.type === 'groupNode'
              && useRFStore.getState().nodes.some(
                (child) => child.parentId === node.id
                  && String((child.data as { parentEntityId?: string })?.parentEntityId ?? '') === parentId,
              ),
          )?.id
          // flow = 横向排列，与投影「父级右侧逐个向右」的子级布局一致
          if (groupId) useRFStore.getState().arrangeGroupChildren(groupId, 'flow')
        }, 200)
      }
    }

    // 父节点不在画布上：按业务接口取真实父级数据补建。
    // 不构造空图占位节点 —— 画布约定禁止造假数据，父级名称/图片必须来自 Lens 业务表。
    if (parentMissing) {
      void listReferenceAssets<LensRole & LensAssetImage>(dramaId, asset.category as ReferenceCategory)
        .then((rows) => {
          const parent = rows.find((row) => String(row.id) === parentId)
          if (!parent) {
            // 查不到父级仍要落地子节点，否则用户点了「添加」却没有任何反应
            commit([childNode])
            toast($(`未找到父级资产，子资产已单独添加`))
            return
          }
          const parentImgUrl = asset.category === ReferenceCategory.Role
            ? String((parent as LensRole).threeImg || '')
            : String((parent as LensAssetImage).url || '')
          const parentLabel = String((parent as LensRole).roleName || (parent as LensAssetImage).name || '')
          // 父节点补在子节点左侧一格，使「父 → 子」保持投影时的横向相邻关系
          const parentPos = childPosition
            ? { x: childPosition.x - (LENS_ASSET_NODE_WIDTH + CHILD_NODE_GAP_X), y: childPosition.y }
            : undefined
          const parentBase = buildAssetNode(parentId, undefined, parentImgUrl, undefined, parentPos)
          const parentNode = { ...parentBase, data: { ...parentBase.data, label: parentLabel || asset.name } }
          commit([parentNode, childNode])
        })
        .catch((reason: unknown) => {
          // 接口失败也要让子节点落地，并如实报错，不静默吞掉
          commit([childNode])
          toast($t('父级资产加载失败：{{value}}', { value: reason instanceof Error ? reason.message : $('未知错误') }))
        })
      return
    }
    commit([childNode])
  }, [dramaId, applyParentChildGroups])

  return (
    <div className="lens-canvas-app">
      <Group className="lens-canvas-topbar" p={8} gap="xs" justify="space-between">
        <Group gap="xs">
          {embeddedInHost && <CanvasReturnListButton className="lens-canvas-return-list" />}
          <Text size="sm" fw={600}>{ $('画布') }</Text>
          <LensEpisodeSelect
            episodeNum={episodeNum}
            onChange={(next) => { void switchEpisode(next) }}
            options={episodeOptions.length > 0 ? episodeOptions : [{ value: String(episodeNum), label: $t('第{{episodeNum}}集', { episodeNum: episodeNum }) }]}
          />
          {/* <Switch
            className="lens-canvas-refs-switch"
            size="xs"
            label="引用"
            checked={showRefs}
            onChange={(e) => toggleShowRefs(e.currentTarget.checked)}
          /> */}
          <Switch
            className="lens-canvas-shot-group-switch"
            size="xs"
            label={$('分镜组')}
            checked={shotGroupOn}
            onChange={(e) => {
              const on = e.currentTarget.checked
              // 手动切换开关时必须作废「已加载布局元信息」，否则下方布局恢复 effect 会因
              // meta.groupOn 与开关状态一致而只重排父子分组、不重建分镜组，
              // 导致关闭后重新打开分镜组无法恢复（组框不出现）。
              loadedLayoutMetaRef.current = null
              setShotGroupOn(on)
              window.localStorage.setItem('lens_shot_group', on ? '1' : '0')
              // 关闭时立即解除分镜组，让节点先恢复可拖动，再由布局 effect 重排
              if (!on) clearShotGroup()
            }}
          />
          <Button
            size="xs"
            variant="light"
            leftSection={<IconBoxMultiple size={14} />}
            onClick={openAssetLibrary}
          >
            { $('资产库') }</Button>
          <Button
            className="lens-canvas-generate-all-assets"
            size="xs"
            variant="light"
            leftSection={<IconWand size={14} />}
            loading={batchGenerating}
            onClick={() => { void handleGenerateAllAssets() }}
          >
            {batchGenerating ? $t('生成中 {{batchFinished}}/{{batchTotal}}', { batchFinished: batchFinished, batchTotal: batchTotal }) : $('生成全部资产')}
          </Button>

        </Group>
        <Group gap="xs">
          {savedAt && <Text size="xs" c="dimmed">{ $('已保存 ') }{savedAt}</Text>}
          <Button
            size="xs"
            variant="light"
            leftSection={<IconSettings size={14} />}
            onClick={() => setConfigModalOpened(true)}
          >
            { $('配置') }</Button>
          {!embeddedInHost && (
            <Button
              size="xs"
              variant="light"
              onClick={() => {
                const target = window.location.pathname.includes('/project/detail/') ? '/project/detail' : '/'
                window.location.href = '/'
              }}
            >
              { $('返回分镜板') }</Button>
          )}
          <ActionIcon
            className="lens-canvas-lang-toggle"
            size="md"
            variant="subtle"
            aria-label={$('切换语言')}
            title={$('切换语言')}
            onClick={() => {
              const next = currentLang === 'zh' ? 'en' : 'zh'
              setLanguage(next)
              setCurrentLang(next)
              // 同步到 URL：initLanguage 的 ?lang= 优先级最高，刷新/重开后仍保持所选语言
              const url = new URL(window.location.href)
              url.searchParams.set('lang', next)
              window.history.replaceState(null, '', url.toString())
            }}
          >
            <IconLanguage className="lens-canvas-lang-toggle-icon" size={16} />
          </ActionIcon>
        </Group>
      </Group>
      {error && <Alert className="lens-canvas-error" color="red" title={$('提示')} mb={8}>{error}</Alert>}
      <div className="lens-canvas-body" style={{ position: 'relative', height: 'calc(100vh - 56px)' }}>
        <LoadingOverlay visible={loading} />
        {/* 任务结果入口必须走 Canvas 的 prop：
            Canvas 内部自渲染 CanvasRenderContext.Provider，外层再包一层会被内层覆盖，
            节点侧永远拿到 undefined（按钮不显示）。 */}
        <Canvas
          className="app-canvas"
          ref={canvasApiRef}
          arrangeHandler={arrangeLayout}
          shotArrange={shotArrange}
          onOpenTaskResult={handleOpenTaskResult}
          onOpenAssetLibrary={openAssetLibraryForSelect}
          lensScriptGeneration={lensScriptGeneration}
          freeformSplit={freeformSplit}
          onShotArrangeChange={(direction) => {
            setShotArrange(direction)
            window.localStorage.setItem('lens_shot_arrange', direction)
            // 点击「排列」即按新方向整理整个画布（图片/分镜/剧本位置 + 分镜组）；
            // 打标记让 shotArrange 变化的 effect 跳过，避免同一动作整理两轮导致工具栏多次闪现。
            arrangeFromButtonRef.current = true
            arrangeByDirection(direction)
          }}
        />
      </div>
      {/* 任务结果抽屉：点节点上的入口按钮打开，只读展示该节点历史生成结果。
          必须传 allNodes：抽屉要按 refNodeId 找出该资产节点衍生出的图片编辑节点，
          再按各衍生节点的 canvasNodeAssetId 查询它们的任务（否则衍生任务永远查不到）。 */}
      <TaskResultDrawer
        opened={taskResultTarget !== null}
        target={taskResultTarget}
        onClose={() => setTaskResultTarget(null)}
        canViewParams={canViewParams}
        onAdoptResult={handleAdoptResult}
      />
      {/* 大图预览弹窗：lens 画布路由提前 return，需在此挂载（否则双击图片无预览） */}
      <PreviewModal />
      {/* 画布内确认弹窗（替代 window.confirm，样式与画布暗色主题一致） */}
      <CanvasConfirmDialogHost />
      {/* 画布「拆分镜参数」弹窗（拆分方式 + 每段时长/总分镜数） */}
      <CanvasSplitParamsDialogHost />
      {/* 画布「配置」弹窗（顶部工具栏入口；与 lens 配置页同源） */}
      <CanvasConfigModal
        opened={configModalOpened}
        dramaId={dramaId}
        onClose={() => setConfigModalOpened(false)}
      />
      {/* 资产库弹窗 */}
      <AssetLibraryModal
        opened={assetLibraryOpened}
        onClose={() => setAssetLibraryOpened(false)}
        dramaId={dramaId}
        onSelectAsset={assetLibraryMode === 'select' ? handleSelectAsset : undefined}
      />
      {/* 「生成全部资产」进度与汇总弹窗：父级完成后才提交子级，失败列出资产名 */}
      <Modal
        className="lens-canvas-batch-assets-modal"
        opened={batchModalOpened}
        onClose={() => { if (!batchGenerating) setBatchModalOpened(false) }}
        title={$('生成全部资产')}
        centered
        size="md"
        closeOnClickOutside={!batchGenerating}
        closeOnEscape={!batchGenerating}
      >
        <Progress
          className="lens-canvas-batch-assets-progress"
          value={batchTotal === 0 ? 0 : Math.round((batchFinished / batchTotal) * 100)}
          mb="xs"
        />
        <Text size="sm" mb={4}>
          { $('已处理') }{batchFinished}/{batchTotal}{ $('：成功 ') }{batchSuccess}{ $('，失败 ') }{batchFailed}{ $('，跳过（已有图）') }{batchSkipped}
        </Text>
        {batchGenerating && batchCurrentLabel ? (
          <Text size="xs" c="dimmed" mb={4}>{ $('当前：') }{batchCurrentLabel}</Text>
        ) : null}
        {batchFailedNames.length > 0 ? (
          <Text size="xs" c="red" style={{ whiteSpace: 'pre-wrap', maxHeight: 180, overflowY: 'auto' }}>
            { $('失败资产：') }{batchFailedNames.join('；')}
          </Text>
        ) : null}
        {!batchGenerating ? (
          <Group justify="flex-end" mt="md">
            <Button size="xs" variant="light" onClick={() => setBatchModalOpened(false)}>{ $('关闭') }</Button>
          </Group>
        ) : null}
      </Modal>

      {/* 右下角 AI 对话：复用 tapcanvas 的 AiChatDialog 组件，对话后端在 lens 画布模式下
          由 api/lensAgentChat.ts 改道到 lens 的 /api/canvas/agent/chat。
          入口显隐由「提示词设置-画布配置 → 画布 Agent 对话入口」控制（默认显示）。 */}
      {aiChatEntryVisible ? (
        <AiChatDialog className="lens-canvas-ai-chat" skillMarketEntryVisible={skillMarketEntryVisible} />
      ) : null}
    </div>
  )
}
