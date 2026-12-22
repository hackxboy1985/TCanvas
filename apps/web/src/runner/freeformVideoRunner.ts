import type { useRFStore } from '../canvas/store'
import type { CloudCanvas } from '../projects/freeformRun'
import { $ } from '../canvas/i18n'
import { collectOrderedUpstreamReferenceItems } from '../canvas/nodes/taskNode/upstreamReferences'
import { ensureCanvasNodeAssetId } from '../canvas/utils/canvasNodeAssetId'
import { toast } from '../ui/toast'
import { queryVideo, submitVideo, VideoRejected } from './freeformVideoApi'

type Store = Pick<ReturnType<typeof useRFStore.getState>, 'nodes' | 'edges' | 'updateNodeData' | 'setNodeStatus' | 'appendLog'>
type Get = () => Store
type Canvas = { canvasId: string; save: () => Promise<CloudCanvas>; active: Set<string> }
let current: Canvas | undefined
const POLL_INTERVAL_MS = 3000
const POLL_TIMEOUT_MS = 600_000

/** 仅在可编辑云画布内注册；已保存的在途任务只查不提，即使有旧视频也要接续。 */
export function bindFreeformVideoCanvas(initial: CloudCanvas, save: Canvas['save'], get: Get) {
  if (!initial.editable) throw new Error($('当前画布不可编辑'))
  const canvas: Canvas = { canvasId: initial.canvasId, save, active: new Set() }
  current = canvas
  for (const { id, data } of get().nodes) {
    if (data.kind !== 'video') continue
    if (data.freeformVideoPending && data.status !== 'error' && !data.canceled) {
      void runFreeformVideo(id, get)
    } else if (data.freeformVideoUnconfirmed && !data.freeformVideoPending) {
      get().setNodeStatus(id, 'error', { lastError: $('上次视频提交结果未知，请先核对任务列表') })
    }
  }
  return () => { if (current === canvas) current = undefined }
}

/** 与参考栏同序，仅收集有图的实际入边。禁止截断、去签名或拼入旧任务的隐式参考。 */
function buildBody(state: Store, nodeId: string, canvasNodeAssetId: number) {
  const data = state.nodes.find(node => node.id === nodeId)?.data
  if (data?.kind !== 'video') throw new Error($('视频节点不存在'))
  const { videoAppId: model, ratio, resolution, duration, prompt } = data
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error($('请输入视频提示词'))
  if (![model, ratio, resolution].every(value => typeof value === 'string' && value.trim()) ||
      typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration <= 0) {
    throw new Error($('请检查视频模型、画幅、分辨率和时长'))
  }
  const images = collectOrderedUpstreamReferenceItems(state.nodes, state.edges, nodeId, Infinity)
    .map(item => item.previewUrl.trim())
  if (images.some(url => !/^https?:\/\//i.test(url))) throw new Error($('请先上传本地参考图'))
  return JSON.stringify({ nodeId, canvasNodeAssetId, model, ratio, resolution, duration, prompt, refImages: [...new Set(images)] })
}

/** 从最新节点追加，兼顾后台成片仅写入 videoUrl 的情况。 */
function completed(data: Record<string, unknown>, taskId: string, url: string) {
  const history: Record<string, unknown>[] = Array.isArray(data.videoResults) ? [...data.videoResults] : []
  if (data.videoUrl && !history.some(item => item?.url === data.videoUrl)) {
    history.push({ url: data.videoUrl, thumbnailUrl: data.videoThumbnailUrl, title: data.videoTitle,
      duration: data.videoDuration, clipRange: data.clipRange })
  }
  history.push({ id: taskId, url })
  return {
    progress: 100, videoUrl: url, videoResults: history, videoPrimaryIndex: history.length - 1,
    videoThumbnailUrl: null, clipRange: null, freeformVideoPending: false,
    lastResult: { id: taskId, at: Date.now(), kind: 'video', preview: { type: 'video', src: url } },
  }
}

/** 同画布同节点互斥；提交前先保存，任务编号明确后只轮询，不自动重发计费请求。 */
export async function runFreeformVideo(id: string, get: Get) {
  const canvas = current
  if (canvas?.active.has(id)) return
  const node = () => get().nodes.find(item => item.id === id && item.data.kind === 'video')
  const target = node()
  if (!target) return
  canvas?.active.add(id)
  let submitting = false
  let taskId = ''
  let asset = target.data.canvasNodeAssetId
  const live = () => {
    const data = node()?.data
    return current === canvas && data && data.canvasNodeAssetId === asset && !data.canceled
  }
  try {
    if (!canvas) throw new Error($('请在可编辑的云端画布中生成视频'))
    if (target.data.freeformVideoPending) {
      if (typeof target.data.videoTaskId !== 'string' || !target.data.videoTaskId) throw new Error($('缺少在途视频任务编号，请核对任务列表'))
      taskId = target.data.videoTaskId
    } else {
      if (target.data.freeformVideoUnconfirmed && !window.confirm($('上次提交结果未知，请先核对任务列表。再次生成可能重复计费，确认继续？'))) return
      const patch = ensureCanvasNodeAssetId(target, get().nodes)
      const value = patch.canvasNodeAssetId
      if (!Number.isSafeInteger(value) || get().nodes.some(item => item.id !== id && item.data.canvasNodeAssetId === value)) {
        throw new Error($('画布节点资产编号无效或重复'))
      }
      const body = buildBody(get(), id, value)
      asset = value
      // 连同节点保存未确认标记，防止提交后刷新、回执丢失时无提示再次扣费。
      get().updateNodeData(id, { ...patch, canceled: false, freeformVideoUnconfirmed: true })
      const saved = await canvas.save()
      if (!live()) return
      if (saved.canvasId !== canvas.canvasId || !saved.editable || !saved.flow.nodes.some(item =>
        item.id === id && item.data.kind === 'video' && item.data.canvasNodeAssetId === value)) {
        throw new Error($('未确认视频节点已保存到当前可编辑画布'))
      }
      if (body !== buildBody(get(), id, value)) throw new Error($('保存期间视频参数或参考图已变化，请重新生成'))
      get().setNodeStatus(id, 'running', { progress: 0 })
      submitting = true
      taskId = await submitVideo(canvas.canvasId, body)
      submitting = false
      if (current !== canvas || node()?.data.canvasNodeAssetId !== asset) return
      get().updateNodeData(id, { videoTaskId: taskId, freeformVideoPending: true, freeformVideoUnconfirmed: false })
      get().appendLog(id, '视频任务已提交：' + taskId)
      if (!live()) return
    }
    get().setNodeStatus(id, 'running', { progress: 0, canceled: false })
    const deadline = Date.now() + POLL_TIMEOUT_MS
    while (live() && node()?.data.videoTaskId === taskId) {
      if (Date.now() >= deadline) throw new Error($('视频查询超时，再次点击生成只会继续查询'))
      const url = await queryVideo(canvas.canvasId, taskId)
      const data = node()?.data
      if (!live() || data?.videoTaskId !== taskId) return
      if (url) {
        get().setNodeStatus(id, 'success', completed(data, taskId, url))
        get().appendLog(id, '视频生成完成：' + taskId)
        return
      }
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
    }
  } catch (error) {
    const data = node()?.data
    if (current !== canvas || !data || data.canvasNodeAssetId !== asset || (taskId && data.videoTaskId !== taskId)) return
    const unknown = submitting && !(error instanceof VideoRejected)
    const message = (unknown ? $('提交结果未知，请先核对任务列表：') : '') +
      (error instanceof Error ? error.message : String(error))
    const patch: Record<string, unknown> = { progress: 0, lastError: message }
    if (!taskId && !target.data.freeformVideoPending) patch.freeformVideoUnconfirmed = unknown
    if (taskId && error instanceof VideoRejected) patch.freeformVideoPending = false
    get().setNodeStatus(id, 'error', patch)
    get().appendLog(id, message)
    console.error('[freeform] 视频任务异常', { id, taskId, message })
    toast(message, 'error')
  } finally {
    canvas?.active.delete(id)
  }
}
