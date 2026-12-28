import type { useRFStore } from '../canvas/store'
import type { CloudCanvas } from '../projects/freeformRun'
import { $ } from '../canvas/i18n'
import { collectOrderedUpstreamMediaSources, getNodeLabel, pickPrimaryImageFromNode } from '../canvas/nodes/taskNode/upstreamReferences'
import { ensureCanvasNodeAssetId } from '../canvas/utils/canvasNodeAssetId'
import { toast } from '../ui/toast'
import { parseImageModelCatalogConfig } from '../config/modelCatalogMeta'
import { preloadModelOptions } from '../config/useModelOptions'
import { ImageRejected, queryImage, submitImage } from './freeformImageApi'

type Store = Pick<ReturnType<typeof useRFStore.getState>, 'nodes' | 'edges' | 'updateNodeData' | 'setNodeStatus' | 'appendLog'>
type Get = () => Store
type Canvas = { canvasId: string; save: () => Promise<CloudCanvas>; active: Set<string> }
let current: Canvas | undefined
const POLL_INTERVAL_MS = 3000
const POLL_TIMEOUT_MS = 600_000

/** 仅在可编辑云画布内注册；已保存的在途任务只查不提，即使有旧图片也要接续。 */
export function bindFreeformImageCanvas(initial: CloudCanvas, save: Canvas['save'], get: Get) {
  if (!initial.editable) throw new Error($('当前画布不可编辑'))
  const canvas: Canvas = { canvasId: initial.canvasId, save, active: new Set() }
  current = canvas
  for (const { id, data } of get().nodes) {
    if (data.kind !== 'image') continue
    if (data.freeformImagePending && data.status !== 'error' && !data.canceled) {
      void runFreeformImage(id, get)
    } else if (data.freeformImageUnconfirmed && !data.freeformImagePending) {
      get().setNodeStatus(id, 'error', { lastError: $('上次图片提交结果未知，请先核对任务列表') })
    }
  }
  return () => { if (current === canvas) current = undefined }
}

/** 手动提交只接受后端支持的完整地址，不能把相对路径或临时预览当成已上传图片。 */
function isUploadedImage(url: string) {
  if (!/^https?:\/\/[^/]/i.test(url) || /[\s\\]/.test(url)) return false
  try {
    const parsed = new URL(url)
    return !parsed.username && !parsed.password
  } catch {
    return false
  }
}

/** 按用户指定图位优先、其余按后台连线顺序收集；校验全部来源后再按完整地址去重。 */
function imageReferences(state: Store, nodeId: string, order: unknown) {
  const { imageSources, videoTailSource } = collectOrderedUpstreamMediaSources(state.nodes, state.edges, nodeId, Infinity)
  const images = imageSources.map(({ node }) => ({ node, previewUrl: pickPrimaryImageFromNode(node) }))
  if (videoTailSource) images.push(videoTailSource)
  const byId = new Map(images.map(item => [item.node.id, item]))
  const ids = new Set<string>()
  if (Array.isArray(order)) {
    for (const id of order) if (typeof id === 'string' && byId.has(id.trim())) ids.add(id.trim())
  }
  for (const edge of state.edges) if (edge.target === nodeId && byId.has(edge.source)) ids.add(edge.source)
  const missing: string[] = []
  const urls = new Set<string>()
  for (const id of ids) {
    const { node, previewUrl } = byId.get(id)!
    if (isUploadedImage(previewUrl)) urls.add(previewUrl)
    else {
      const name = node.data.assetName
      missing.push(typeof name === 'string' && name.trim() || getNodeLabel(node))
    }
  }
  if (missing.length) throw new Error($('以下资产缺少有效参考图，请先生成或上传公网图片：') + missing.join('、'))
  return [...urls]
}

const DEFAULT_IMAGE_ASPECT = '16:9'

/** 与 TaskNode 的 normalizeImageAspect 一致：缺省或 auto 都回落到 16:9。 */
function normalizedImageAspect(value: unknown) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw || raw.toLowerCase() === 'auto') return DEFAULT_IMAGE_ASPECT
  return raw
}

/** 与 TaskNode 的 normalizeImageResolutionSetting 一致：trim 并去掉空白。 */
function normalizedImageResolution(data: Record<string, unknown>) {
  const value = typeof data.imageResolution === 'string' && data.imageResolution.trim()
    ? data.imageResolution
    : data.resolution
  return typeof value === 'string' ? value.trim().replace(/\s+/g, '') : ''
}

/** 新建图片节点可能还没有 aspect/分辨率（TaskNode 只在值变化时写回 data），提交前按 UI 同一套口径补齐。 */
async function fillImageNodeDefaults(state: Store, nodeId: string) {
  const data = state.nodes.find(node => node.id === nodeId)?.data
  if (!data || data.kind !== 'image') return {}
  const patch: Record<string, unknown> = {}
  const aspect = normalizedImageAspect(data.aspect)
  if (aspect !== data.aspect) patch.aspect = aspect
  if (!normalizedImageResolution(data)) {
    const model = typeof data.imageModel === 'string' ? data.imageModel.trim() : ''
    const option = (await preloadModelOptions('image', true)).find(item => item.value === model)
    const config = parseImageModelCatalogConfig(option?.meta)
    const fallback = config?.resolutionOptions[0]?.value
    if (fallback) {
      patch.imageResolution = fallback
      patch.resolution = fallback
    }
  }
  return patch
}

/** 保存前后均校验真实入边，避免在保存期间丢失图位。 */
function buildBody(state: Store, nodeId: string, canvasNodeAssetId: number) {
  const data = state.nodes.find(node => node.id === nodeId)?.data
  if (data?.kind !== 'image') throw new Error($('图片节点不存在'))
  const { imageModel: model, aspect: ratio, prompt } = data
  const resolution = typeof data.imageResolution === 'string' && data.imageResolution.trim()
    ? data.imageResolution.trim()
    : typeof data.resolution === 'string' ? data.resolution.trim() : ''
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error($('请输入图片提示词'))
  if (typeof model !== 'string' || !model.trim() || typeof ratio !== 'string' || !ratio.trim() || !resolution) {
    throw new Error($('请检查图片模型、画幅和分辨率'))
  }
  const refImages = imageReferences(state, nodeId, data.upstreamReferenceOrder)
  return JSON.stringify({ nodeId, canvasNodeAssetId, imageAppId: model.trim(), ratio: ratio.trim(), resolution, prompt, refImages })
}

/** 从最新节点追加，兼顾后台成片仅写入 imageUrl 的情况；同址结果不重复追加。 */
function completed(data: Record<string, unknown>, taskId: string, url: string) {
  const history: Record<string, unknown>[] = Array.isArray(data.imageResults) ? [...data.imageResults] : []
  if (typeof data.imageUrl === 'string' && data.imageUrl && !history.some(item => item?.url === data.imageUrl)) {
    history.push({ url: data.imageUrl, title: typeof data.imageTitle === 'string' ? data.imageTitle : undefined })
  }
  let index = history.findIndex(item => item?.url === url)
  if (index < 0) {
    history.push({ id: taskId, url })
    index = history.length - 1
  }
  return {
    progress: 100, imageUrl: url, imageResults: history, imagePrimaryIndex: index,
    freeformImagePending: false,
    lastResult: { id: taskId, at: Date.now(), kind: 'image', preview: { type: 'image', src: url } },
  }
}

/** 同画布同节点互斥；提交前先保存，任务编号明确后只轮询，不自动重发计费请求。 */
export async function runFreeformImage(id: string, get: Get) {
  const canvas = current
  if (canvas?.active.has(id)) return
  const node = () => get().nodes.find(item => item.id === id && item.data.kind === 'image')
  const target = node()
  if (!target) return
  canvas?.active.add(id)
  const wasUnconfirmed = Boolean(target.data.freeformImageUnconfirmed)
  let submitting = false
  let taskId = ''
  let asset = target.data.canvasNodeAssetId
  const live = () => {
    const data = node()?.data
    return current === canvas && data && data.canvasNodeAssetId === asset && !data.canceled
  }
  try {
    if (!canvas) throw new Error($('请在可编辑的云端画布中生成图片'))
    if (target.data.freeformImagePending) {
      if (typeof target.data.freeformImageTaskId !== 'string' || !target.data.freeformImageTaskId) throw new Error($('缺少在途图片任务编号，请核对任务列表'))
      taskId = target.data.freeformImageTaskId
    } else {
      const patch = ensureCanvasNodeAssetId(target, get().nodes)
      const value = patch.canvasNodeAssetId
      if (!Number.isSafeInteger(value) || get().nodes.some(item => item.id !== id && item.data.canvasNodeAssetId === value)) {
        throw new Error($('画布节点资产编号无效或重复'))
      }
      const defaults = await fillImageNodeDefaults(get(), id)
      if (Object.keys(defaults).length) get().updateNodeData(id, defaults)
      const body = buildBody(get(), id, value)
      if (wasUnconfirmed && !window.confirm($('上次提交结果未知，请先核对任务列表。再次生成可能重复计费，确认继续？'))) return
      asset = value
      // 连同节点保存未确认标记，防止提交后刷新、回执丢失时无提示再次扣费。
      get().updateNodeData(id, { ...patch, ...defaults, canceled: false, freeformImageUnconfirmed: true })
      const saved = await canvas.save()
      if (!live()) return
      if (saved.canvasId !== canvas.canvasId || !saved.editable || !saved.flow.nodes.some(item =>
        item.id === id && item.data.kind === 'image' && item.data.canvasNodeAssetId === value)) {
        throw new Error($('未确认图片节点已保存到当前可编辑画布'))
      }
      if (body !== buildBody(get(), id, value)) throw new Error($('保存期间图片参数或参考图已变化，请重新生成'))
      get().setNodeStatus(id, 'running', { progress: 0 })
      submitting = true
      taskId = await submitImage(canvas.canvasId, body)
      submitting = false
      if (current !== canvas || node()?.data.canvasNodeAssetId !== asset) return
      get().updateNodeData(id, { freeformImageTaskId: taskId, freeformImagePending: true, freeformImageUnconfirmed: false })
      get().appendLog(id, '图片任务已提交：' + taskId)
      if (!live()) return
      // 回执后立刻把 taskId 持久化：刷新后才能据此续查，而不是退化为「上次提交结果未知」。
      await canvas.save()
      if (!live()) return
    }
    get().setNodeStatus(id, 'running', { progress: 0, canceled: false })
    const deadline = Date.now() + POLL_TIMEOUT_MS
    while (live() && node()?.data.freeformImageTaskId === taskId) {
      if (Date.now() >= deadline) throw new Error($('图片查询超时，再次点击生成只会继续查询'))
      const url = await queryImage(canvas.canvasId, taskId)
      const data = node()?.data
      if (!live() || data?.freeformImageTaskId !== taskId) return
      if (url) {
        get().setNodeStatus(id, 'success', completed(data, taskId, url))
        get().appendLog(id, '图片生成完成：' + taskId)
        return
      }
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
    }
  } catch (error) {
    const data = node()?.data
    if (current !== canvas || !data || data.canvasNodeAssetId !== asset || (taskId && data.freeformImageTaskId !== taskId)) return
    const unknown = submitting && !(error instanceof ImageRejected)
    const message = (unknown ? $('提交结果未知，请先核对任务列表：') : '') +
      (error instanceof Error ? error.message : String(error))
    const patch: Record<string, unknown> = { progress: 0, lastError: message }
    if (!taskId && !target.data.freeformImagePending) patch.freeformImageUnconfirmed = unknown || wasUnconfirmed
    if (taskId && error instanceof ImageRejected) patch.freeformImagePending = false
    get().setNodeStatus(id, 'error', patch)
    get().appendLog(id, message)
    console.error('[freeform] 图片任务异常', { id, taskId, message })
    toast(message, 'error')
  } finally {
    canvas?.active.delete(id)
  }
}
