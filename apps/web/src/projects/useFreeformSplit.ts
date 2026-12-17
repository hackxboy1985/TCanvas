/**
 * 画布自由节点「转剧本 / 拆分镜」hook（kind=text / scriptDoc 自由文本节点）。
 *
 * <p>与 {@link useLensScriptGeneration#splitShots}（lens 剧本/台本节点）的区别：
 * <ul>
 *   <li>不依赖 dramaId/episodeNum：转剧本直接交给 {@code POST /api/canvas/novelToScript}，
 *       拆分镜直接交给 {@code POST /api/canvas/splitShot}；</li>
 *   <li>结果<b>只落画布</b>：转剧本生成一个 kind=scriptDoc 的「剧本」节点；拆分镜每镜一个分镜节点 +
 *       角色/场景/道具分组节点 + 连线。不写 lens 业务表、不自动执行节点；</li>
 *   <li>进行中按钮 loading、同步加锁禁止重复点击；失败给中文提示（含后端错误码）。</li>
 * </ul>
 */
import { useCallback, useMemo, useRef, useState } from 'react'
import type { Edge, Node } from '@xyflow/react'
import { splitShotFreeform, novelToScriptFreeform, lensErrorReason } from '../api/lens'
import { useRFStore } from '../canvas/store'
import { getNodeAbsPosition, getNodeSize } from '../canvas/utils/nodeBounds'
import { useUIStore } from '../ui/uiStore'
import { toast } from '../ui/toast'
import {
  buildFreeformSplitCanvasPlan,
  describeFreeformSplitPlan,
  resolveFreeformSplitNodePositions,
  type FreeformSplitCanvasPlan,
} from './freeformSplitNodes'
import { buildFreeformScriptNode } from './freeformScriptNodes'

import { $, $t } from '../canvas/i18n'
/** 拆分镜兜底时长（秒）：剧配置未给出 maxVideoDuration 时与后端默认值一致 */
const DEFAULT_SPLIT_VALUE_SECONDS = 15

/** 自由文本节点「转剧本 / 拆分镜」能力（由画布宿主实现并经 Canvas prop 注入节点工具栏） */
export interface FreeformSplitActions {
  /** 是否正在拆分（按钮 loading） */
  splitting: boolean
  /** 是否正在转剧本（按钮 loading） */
  convertingToScript: boolean
  /**
   * 拆分指定文本节点的正文，并在画布上生成分镜/资产自由节点。
   *
   * @param nodeId 被拆分的自由文本节点 id
   * @param content 该节点的纯文本正文
   */
  splitFreeform: (nodeId: string, content: string) => void
  /**
   * 把指定文本节点的正文转为剧本，并在画布上生成一个「剧本」自由节点（kind=scriptDoc）。
   *
   * @param nodeId 被转换的自由文本节点 id
   * @param content 该节点的纯文本正文
   */
  convertToScript: (nodeId: string, content: string) => void
}

/** 生成节点相对来源节点的摆放起点（来源节点右侧，避开下方工具栏） */
function resolveNodeOrigin(anchorNodeId: string): { x: number; y: number } {
  const nodes = useRFStore.getState().nodes
  const nodesById = new Map(nodes.map((node) => [node.id, node] as const))
  const anchorNode = nodesById.get(anchorNodeId)
  if (!anchorNode) {
    return { x: 0, y: 0 }
  }
  const anchorPosition = getNodeAbsPosition(anchorNode, nodesById)
  const anchorSize = getNodeSize(anchorNode)
  return {
    x: anchorPosition.x + anchorSize.w + 120,
    y: anchorPosition.y,
  }
}

/**
 * 把生成计划转成 React Flow 节点与连线（补全真实 id、父子关系与绝对坐标）。
 *
 * @param plan   生成计划
 * @param origin 摆放起点
 * @returns 待写入画布的节点与连线
 */
function materializePlan(
  plan: FreeformSplitCanvasPlan,
  origin: { x: number; y: number },
): { nodes: Node[]; edges: Edge[] } {
  const positions = resolveFreeformSplitNodePositions(plan)
  // 每次拆分的 id 前缀唯一：同一来源节点多次拆分不会与上一次生成的节点 id 冲突
  const idPrefix = `freeform-split-${Date.now().toString(36)}-`
  const idByClientId = new Map<string, string>()
  for (const spec of plan.nodes) {
    idByClientId.set(spec.clientId, `${idPrefix}${spec.clientId}`)
  }
  const nodes: Node[] = plan.nodes.map((spec) => {
    const data = spec.data as { parentClientId?: string }
    const parentId = data.parentClientId ? idByClientId.get(data.parentClientId) : undefined
    const position = positions.get(spec.clientId) || spec.position
    return {
      id: String(idByClientId.get(spec.clientId)),
      type: spec.type,
      position: parentId ? position : { x: origin.x + position.x, y: origin.y + position.y },
      ...(parentId ? { parentId } : null),
      style: { width: spec.style.width, height: spec.style.height },
      data: spec.data,
    } as Node
  })
  const edges: Edge[] = plan.edges.map((edgeSpec) => ({
    id: `edge-freeform-split-${edgeSpec.sourceClientId}-${edgeSpec.targetClientId}`,
    source: String(idByClientId.get(edgeSpec.sourceClientId)),
    target: String(idByClientId.get(edgeSpec.targetClientId)),
    sourceHandle: edgeSpec.sourceHandle,
    targetHandle: edgeSpec.targetHandle,
    type: 'typed',
  })) as Edge[]
  return { nodes, edges }
}

/**
 * 自由节点拆分镜 hook。
 *
 * @returns 拆分状态与触发方法（引用稳定，供节点工具栏透传）
 */
export function useFreeformSplit(): FreeformSplitActions {
  const [splitting, setSplitting] = useState(false)
  const [convertingToScript, setConvertingToScript] = useState(false)
  /**
   * 同步动作锁：按钮 loading 要等下一次渲染才生效，连续点击的间隔内会被判成「未在运行」
   * 而重复请求（会重复扣积分）。转剧本与拆分镜共用一个锁，保证同一时刻只提交一个请求。
   */
  const busyRef = useRef(false)

  const splitFreeform = useCallback((nodeId: string, content: string): void => {
    if (busyRef.current) return
    const text = String(content || '').trim()
    if (!text) {
      toast($('节点正文为空，无法拆分镜'), 'warning')
      return
    }
    busyRef.current = true
    setSplitting(true)
    void (async () => {
      try {
        // 每段时长取剧配置（与分镜板 maxVideoDuration 同源），未配置时用后端默认 15 秒
        const configuredDuration = Number(useUIStore.getState().lensProjectConfig?.maxVideoDuration)
        const splitValue = Number.isFinite(configuredDuration) && configuredDuration >= 1
          ? Math.trunc(configuredDuration)
          : DEFAULT_SPLIT_VALUE_SECONDS
        const result = await splitShotFreeform({ content: text, splitType: 'BY_DURATION', splitValue })
        const plan = buildFreeformSplitCanvasPlan(result.shots, {
          sourceNodeId: nodeId,
          origin: { x: 0, y: 0 },
        })
        const origin = resolveNodeOrigin(nodeId)
        const { nodes, edges } = materializePlan(plan, origin)
        const createdIds = useRFStore.getState().appendGraph(nodes, edges)
        if (createdIds.length === 0) {
          throw new Error($('拆分镜结果未能写入画布（节点为空或与已有节点冲突）'))
        }
        // 双击文本节点编辑会进入「聚焦子图」模式；新生成的分镜节点与来源节点没有连线，
        // 不退出聚焦会被隐藏。生成完成后统一退出聚焦，让新节点可见（宿主可再 fitView）。
        useUIStore.getState().clearFocusedSubgraph()
        toast(describeFreeformSplitPlan(plan, result.chargedCredit), 'success')
      } catch (error) {
        // 后端错误码会拼在 msg 里（如「（错误码：ERR-xxx）」），直接展示便于用户反馈
        toast($t('拆分镜失败：{{error}}', { error: lensErrorReason(error) }), 'error')
      } finally {
        busyRef.current = false
        setSplitting(false)
      }
    })()
  }, [])

  const convertToScript = useCallback((nodeId: string, content: string): void => {
    if (busyRef.current) return
    const text = String(content || '').trim()
    if (!text) {
      toast($('节点正文为空，无法转剧本'), 'warning')
      return
    }
    busyRef.current = true
    setConvertingToScript(true)
    void (async () => {
      try {
        const result = await novelToScriptFreeform({ content: text })
        const sourceNode = useRFStore.getState().nodes.find((node) => String(node.id) === nodeId)
        const rawSourceLabel = (sourceNode?.data as { label?: unknown } | undefined)?.label
        const sourceLabel = typeof rawSourceLabel === 'string' ? rawSourceLabel : ''
        const origin = resolveNodeOrigin(nodeId)
        const scriptNode = buildFreeformScriptNode({
          sourceNodeId: nodeId,
          sourceLabel,
          screenplay: result.screenplay,
          position: origin,
        })
        const createdIds = useRFStore.getState().appendGraph([scriptNode], [])
        if (createdIds.length === 0) {
          throw new Error($('转剧本结果未能写入画布（节点为空或与已有节点冲突）'))
        }
        // 双击编辑触发聚焦子图时，新剧本节点不在聚焦子图内会被隐藏；先退出聚焦（宿主可再 fitView）
        useUIStore.getState().clearFocusedSubgraph()
        const creditText = result.chargedCredit > 0
          ? $t('，消耗 {{chargedCredit}} 积分', { chargedCredit: result.chargedCredit })
          : ''
        toast(`${$t('已生成剧本（{{chars}} 字）', { chars: result.screenplay.length })}${creditText}`, 'success')
      } catch (error) {
        // 后端错误码会拼在 msg 里（如「（错误码：ERR-xxx）」），直接展示便于用户反馈
        toast($t('转剧本失败：{{error}}', { error: lensErrorReason(error) }), 'error')
      } finally {
        busyRef.current = false
        setConvertingToScript(false)
      }
    })()
  }, [])

  return useMemo(
    () => ({ splitting, convertingToScript, splitFreeform, convertToScript }),
    [splitting, convertingToScript, splitFreeform, convertToScript],
  )
}