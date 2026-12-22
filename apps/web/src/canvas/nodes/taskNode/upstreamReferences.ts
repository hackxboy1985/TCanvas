import type { Edge, Node } from '@xyflow/react'
import { buildAssetRefId } from '../../../runner/assetReference'
import { isRemoteUrl } from './utils'
import { roleName } from './roleVoice'

type NodeDataRecord = Record<string, unknown>
type UnknownRecord = Record<string, unknown>

export type OrderedUpstreamImageSource = {
  edgeId: string
  node: Node
}

export type OrderedUpstreamVideoTailSource = {
  edgeId: string
  node: Node
  previewUrl: string
}

export type OrderedUpstreamReferenceItem = {
  edgeId: string
  sourceNodeId: string
  sourceKind: 'image' | 'imageEdit' | 'video'
  label: string
  roleName?: string
  assetCategory?: number
  previewUrl: string
  /** 是否为站位参考图（assetCategory=4 / 视频抽帧 / 锚点类型 staging） */
  isStagingReference: boolean
}

export type NodePrimaryAssetReference = {
  url: string
  assetId: string | null
  assetRefId: string
  displayName: string
}

const IMAGE_REFERENCE_NODE_KINDS = new Set(['image', 'imageEdit', 'storyboard'])

/**
 * 上游参考图来源节点的默认上限。
 *
 * <p>非 lens 链路的既有口径是 3 个来源；lens 画布的多参考图任务（局部编辑、多图层）
 * 需要按图位收集更多来源，由调用方显式传入更大上限，这里仅保留默认值。
 */
const DEFAULT_UPSTREAM_IMAGE_SOURCE_LIMIT = 3

function isVideoReferenceNodeKind(kind: string): boolean {
  return kind === 'video' || kind === 'composeVideo'
}

/**
 * 判断来源节点是否为「站位参考图」。
 *
 * <p>判定依据（任一命中即可）：
 * <ol>
 *   <li>assetCategory=4：与 Lens 的 lens_asset_image type=3（站位参考）对齐；</li>
 *   <li>source='video_frame'：视频抽帧图，表达空间站位/机位关系；</li>
 *   <li>锚点绑定里存在 kind='staging' 的锚点。</li>
 * </ol>
 */
function isStagingReferenceNode(node: Node): boolean {
  const data = getNodeDataRecord(node)
  if (Number(data.assetCategory) === 4) return true
  if (getTrimmedString(data.source) === 'video_frame') return true
  const anchors = Array.isArray(data.anchorBindings) ? data.anchorBindings : []
  return anchors.some((anchor) => {
    if (!anchor || typeof anchor !== 'object') return false
    return getTrimmedString((anchor as UnknownRecord).kind) === 'staging'
  })
}

function getReferenceOrderForTargetNode(nodes: Node[], targetId: string): string[] {
  const targetNode = nodes.find((node) => node.id === targetId)
  const data = getNodeDataRecord(targetNode)
  const raw = data.upstreamReferenceOrder
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
}

function applyReferenceOrder<T extends { sourceNodeId: string }>(items: T[], order: string[]): T[] {
  if (!items.length || !order.length) return items
  const rankById = new Map(order.map((id, index) => [id, index] as const))
  return [...items].sort((left, right) => {
    const leftRank = rankById.get(left.sourceNodeId)
    const rightRank = rankById.get(right.sourceNodeId)
    if (leftRank === undefined && rightRank === undefined) return 0
    if (leftRank === undefined) return 1
    if (rightRank === undefined) return -1
    return leftRank - rightRank
  })
}

function getNodeDataRecord(node: Pick<Node, 'data'> | null | undefined): NodeDataRecord {
  const raw = node?.data
  return raw && typeof raw === 'object' ? (raw as NodeDataRecord) : {}
}

function getTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function getRecordArray(value: unknown): UnknownRecord[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is UnknownRecord => Boolean(item) && typeof item === 'object')
}

function resolvePrimaryIndex(length: number, rawIndex: unknown): number {
  return typeof rawIndex === 'number' && rawIndex >= 0 && rawIndex < length ? rawIndex : 0
}

export function getNodeLabel(node: Node): string {
  const data = getNodeDataRecord(node)
  return getTrimmedString(data.label) || String(node.id)
}

function getPrimaryImageResultRecord(node: Node | null | undefined): UnknownRecord | null {
  const data = getNodeDataRecord(node)
  const results = getRecordArray(data.imageResults)
  if (results.length === 0) return null
  const primaryIndex = resolvePrimaryIndex(results.length, data.imagePrimaryIndex)
  return results[primaryIndex] || results[0] || null
}

export function extractNodePrimaryAssetReference(node: Node | null | undefined): NodePrimaryAssetReference | null {
  if (!node) return null
  const data = getNodeDataRecord(node)
  const url = pickPrimaryImageFromNode(node)
  if (!isRemoteUrl(url)) return null

  const primaryResult = getPrimaryImageResultRecord(node)
  const assetId =
    getTrimmedString(primaryResult?.assetId) ||
    getTrimmedString(data.assetId) ||
    ''
  const displayName =
    getTrimmedString(primaryResult?.assetName) ||
    getTrimmedString(primaryResult?.title) ||
    getTrimmedString(data.assetName) ||
    getNodeLabel(node)
  const assetRefId =
    getTrimmedString(primaryResult?.assetRefId) ||
    getTrimmedString(data.assetRefId) ||
    buildAssetRefId({
      assetId: assetId || null,
      name: displayName || null,
      title: getNodeLabel(node),
      fallbackPrefix: 'ref',
    })

  return {
    url,
    assetId: assetId || null,
    assetRefId,
    displayName,
  }
}

export function pickPrimaryImageFromNode(node: Node | null | undefined): string {
  const data = getNodeDataRecord(node)
  const results = getRecordArray(data.imageResults)
  const primaryIndex = resolvePrimaryIndex(results.length, data.imagePrimaryIndex)
  const primaryFromResults = getTrimmedString(results[primaryIndex]?.url)
  const primaryFallback = getTrimmedString(data.imageUrl)
  if (primaryFromResults || primaryFallback) return primaryFromResults || primaryFallback

  const storyboardCells = getRecordArray(data.storyboardEditorCells)
  const firstStoryboardCellImage = storyboardCells
    .map((cell) => getTrimmedString(cell.imageUrl))
    .find(Boolean)

  return firstStoryboardCellImage || ''
}

export function pickVideoTailFrameFromNode(node: Node | null | undefined): string {
  const data = getNodeDataRecord(node)
  const results = getRecordArray(data.videoResults)
  const primaryIndex = resolvePrimaryIndex(results.length, data.videoPrimaryIndex)
  const fromResults = getTrimmedString(results[primaryIndex]?.thumbnailUrl) || getTrimmedString(results[0]?.thumbnailUrl)
  const fromNode = getTrimmedString(data.videoThumbnailUrl)
  return fromResults || fromNode || ''
}

export function collectPoseReferenceUrlsFromNode(node: Node | null | undefined): string[] {
  const data = getNodeDataRecord(node)
  const output: string[] = []
  const poseRefs = Array.isArray(data.poseReferenceImages) ? data.poseReferenceImages : []
  if (poseRefs.length > 0) {
    poseRefs.forEach((value) => {
      const url = getTrimmedString(value)
      if (url) output.push(url)
    })
    return output
  }
  const stickmanUrl = getTrimmedString(data.poseStickmanUrl)
  if (stickmanUrl) output.push(stickmanUrl)
  return output
}

export function collectOrderedUpstreamMediaSources(
  nodes: Node[],
  edges: Edge[],
  targetId: string,
  maxImageSources: number = DEFAULT_UPSTREAM_IMAGE_SOURCE_LIMIT,
): {
  imageSources: OrderedUpstreamImageSource[]
  videoTailSource: OrderedUpstreamVideoTailSource | null
} {
  const inbound = edges.filter((edge) => edge.target === targetId)
  if (inbound.length === 0) {
    return {
      imageSources: [],
      videoTailSource: null,
    }
  }

  const imageSources: OrderedUpstreamImageSource[] = []
  const seen = new Set<string>()
  let videoTailSource: OrderedUpstreamVideoTailSource | null = null

  for (const edge of [...inbound].reverse()) {
    const sourceNode = nodes.find((node) => node.id === edge.source)
    if (!sourceNode || seen.has(sourceNode.id)) continue

    const data = getNodeDataRecord(sourceNode)
    const kind = getTrimmedString(data.kind)
    if (!kind) continue

    if (!videoTailSource && isVideoReferenceNodeKind(kind)) {
      const previewUrl = pickVideoTailFrameFromNode(sourceNode)
      seen.add(sourceNode.id)
      if (isRemoteUrl(previewUrl)) {
        videoTailSource = {
          edgeId: edge.id,
          node: sourceNode,
          previewUrl,
        }
      }
      continue
    }

    if (!IMAGE_REFERENCE_NODE_KINDS.has(kind)) continue

    seen.add(sourceNode.id)
    imageSources.push({
      edgeId: edge.id,
      node: sourceNode,
    })
    if (imageSources.length >= Math.max(1, Math.trunc(maxImageSources))) break
  }

  const referenceOrder = getReferenceOrderForTargetNode(nodes, targetId)
  const orderedImageSources = applyReferenceOrder(
    imageSources.map((item) => ({ ...item, sourceNodeId: item.node.id })),
    referenceOrder,
  ).map(({ sourceNodeId: _sourceNodeId, ...item }) => item)
  const orderedVideoTailSource = videoTailSource
    ? applyReferenceOrder(
        [{ ...videoTailSource, sourceNodeId: videoTailSource.node.id }],
        referenceOrder,
      )[0] ?? null
    : null

  return {
    imageSources: orderedImageSources,
    videoTailSource: orderedVideoTailSource,
  }
}

export function collectOrderedUpstreamReferenceItems(
  nodes: Node[],
  edges: Edge[],
  targetId: string,
  maxImageSources: number = DEFAULT_UPSTREAM_IMAGE_SOURCE_LIMIT,
): OrderedUpstreamReferenceItem[] {
  return buildReferenceItems(nodes, edges, targetId, maxImageSources, false)
}

/** 视频弹窗按实际入边展示所有图片资产；未出图的卡片只供展示，不进入生成引用。 */
export function collectUpstreamReferenceStripItems(nodes: Node[], edges: Edge[], targetId: string): OrderedUpstreamReferenceItem[] {
  const target = nodes.find(node => node.id === targetId)
  if (!isVideoReferenceNodeKind(getTrimmedString(target?.data.kind))) {
    return collectOrderedUpstreamReferenceItems(nodes, edges, targetId)
  }
  return buildReferenceItems(nodes, edges, targetId, Number.POSITIVE_INFINITY, true)
}

function buildReferenceItems(
  nodes: Node[], edges: Edge[], targetId: string, maxImageSources: number, videoStrip: boolean,
): OrderedUpstreamReferenceItem[] {
  const { imageSources, videoTailSource } = collectOrderedUpstreamMediaSources(nodes, edges, targetId, maxImageSources)
  const items: OrderedUpstreamReferenceItem[] = []

  if (videoTailSource) {
    items.push({
      edgeId: videoTailSource.edgeId,
      sourceNodeId: videoTailSource.node.id,
      sourceKind: 'video',
      label: getNodeLabel(videoTailSource.node),
      previewUrl: videoTailSource.previewUrl,
      isStagingReference: isStagingReferenceNode(videoTailSource.node),
    })
  }

  imageSources.forEach(({ edgeId, node }) => {
    const previewUrl = pickPrimaryImageFromNode(node)
    const kind = getTrimmedString(getNodeDataRecord(node).kind)
    // 自由画布的角色、场景和道具也是图片节点，不要求拥有剧集投影身份。
    if (!isRemoteUrl(previewUrl) && !(videoStrip && kind === 'image' && (!previewUrl || previewUrl.startsWith('/')))) return
    items.push({
      edgeId,
      sourceNodeId: node.id,
      sourceKind: kind === 'imageEdit' ? 'imageEdit' : 'image',
      ...(videoStrip && (node.data.assetKind === 'SCENE' || node.data.splitAssetCategory === 2) ? { assetCategory: 2 } : {}),
      ...(videoStrip && roleName(node.data) ? { roleName: roleName(node.data) } : {}),
      label: videoStrip ? getTrimmedString(node.data.assetName) || getNodeLabel(node) : getNodeLabel(node),
      previewUrl,
      isStagingReference: isStagingReferenceNode(node),
    })
  })

  const order = getReferenceOrderForTargetNode(nodes, targetId)
  // 视频工具栏与实际提交统一：用户指定顺序优先，其余按入边正序排列。
  if (videoStrip) {
    const ids = new Set(order)
    for (const edge of edges) if (edge.target === targetId) ids.add(edge.source)
    return applyReferenceOrder(items, [...ids])
  }
  return applyReferenceOrder(items, order)
}
