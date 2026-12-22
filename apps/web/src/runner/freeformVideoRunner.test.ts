import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Node } from '@xyflow/react'
import type { CloudCanvas } from '../projects/freeformRun'
import { bindFreeformVideoCanvas, runFreeformVideo } from './freeformVideoRunner'

vi.mock('../ui/toast', () => ({ toast: vi.fn() }))
vi.mock('../canvas/i18n', () => ({ $: (text: string) => text }))
const taskId = '9223372036854775807'
const old = 'https://example.org/old.mp4'
const videoUrl = 'https://example.org/new.mp4'
const response = (data: unknown) => Response.json({ code: 200, data })
const fetchMock = vi.fn<[string, RequestInit], Promise<Response>>()
let unbind: (() => void) | undefined
beforeEach(() => {
  vi.stubGlobal('document', { cookie: '' })
  vi.stubGlobal('fetch', fetchMock.mockReset())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  unbind?.()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** 只模拟画布状态和云端回包，绝不调用真实服务。 */
function fixture() {
  const position = { x: 0, y: 0 }
  const data: Record<string, unknown> = { kind: 'video', prompt: '镜头', videoAppId: '7', ratio: '16:9',
    resolution: '720p', duration: 5, videoUrl: old, upstreamReferenceOrder: ['3', '0', '1', '2', '4', '5'] }
  const inputs: Node[] = ['a', 'b', 'a', 'b', 'c', 'd'].map((name, index) => ({ id: String(index), position,
    data: { kind: 'image', imageUrl: name && 'https://example.org/' + name } }))
  const nodes = [...inputs, { id: 'v', data, position }]
  const edges = inputs.map(({ id }) => ({ id, source: id, target: 'v' }))
  const canvas: CloudCanvas = { canvasId: '123', editable: true, version: 1, name: '测试',
    flow: { nodes, edges, viewport: { ...position, zoom: 1 } } }
  const save = vi.fn(async () => structuredClone(canvas))
  const get = () => ({ nodes, edges, appendLog: vi.fn(),
    updateNodeData: (_: string, patch: Record<string, unknown>) => Object.assign(data, patch),
    setNodeStatus: (_: string, status: string, patch?: Record<string, unknown>) => Object.assign(data, { status }, patch),
  })
  unbind = bindFreeformVideoCanvas(canvas, save, get)
  return { data, save, canvas, get, run: () => runFreeformVideo('v', get) }
}

it('点亮角色时校验绑定并提交本镜标记，音频地址只由服务端解析', async () => {
  const { data, get, run, save } = fixture()
  Object.assign(get().nodes[0].data, { assetKind: 'ROLE', assetName: '小雨' })
  data.speakerName = '小雨'
  await run()
  expect(save).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
  get().nodes.push({ id: 'voice', position: { x: 0, y: 0 }, data: { kind: 'audio', audioUrl: 'https://example.org/rain.wav' } })
  get().edges.push({ id: 'voice-edge', source: 'voice', target: '0' })
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId, pending: false, videoUrl }))
  await run()
  const body = JSON.parse(String(fetchMock.mock.calls[0][1].body))
  expect(body.speakerName).toBe('小雨')
  expect(body.audios).toBeUndefined()
})

it('保存期间熄灭角色不能按旧选择提交', async () => {
  const { data, get, run, save, canvas } = fixture()
  Object.assign(get().nodes[0].data, { assetKind: 'ROLE', assetName: '小雨' })
  data.speakerName = '小雨'
  get().nodes.push({ id: 'voice', position: { x: 0, y: 0 }, data: { kind: 'audio', audioUrl: 'https://example.org/rain.wav' } })
  get().edges.push({ id: 'voice-edge', source: 'voice', target: '0' })
  save.mockImplementationOnce(async () => { data.speakerName = ''; return structuredClone(canvas) })
  await run()
  expect(save).toHaveBeenCalledOnce()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('先保存，连续点击只提交一次，全量图位按序去重后轮询并保留旧产物', async () => {
  vi.useFakeTimers()
  const { data, save, run } = fixture()
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId, pending: true }))
    .mockResolvedValueOnce(response({ taskId, pending: false, videoUrl }))
  const running = run()
  expect(fetchMock).not.toHaveBeenCalled()
  await run()
  await vi.advanceTimersByTimeAsync(3000)
  await running
  expect(save).toHaveBeenCalledTimes(1)
  expect(data.canvasNodeAssetId).toEqual(expect.any(Number))
  expect(fetchMock).toHaveBeenCalledTimes(3)
  const [path, options] = fetchMock.mock.calls[0]
  expect(path).toBe('/api/canvas/freeform/canvases/123/videoNode/submit')
  expect(options?.method).toBe('POST')
  expect(JSON.parse(String(options?.body))).toEqual({ nodeId: 'v', canvasNodeAssetId: data.canvasNodeAssetId,
    model: '7', ratio: '16:9', resolution: '720p', duration: 5, prompt: '镜头',
    refImages: ['b', 'a', 'c', 'd'].map(name => 'https://example.org/' + name) })
  expect(fetchMock.mock.calls[2][0]).toBe('/api/canvas/freeform/canvases/123/videoNode/tasks/' + taskId)
  expect(data).toMatchObject({ status: 'success', videoUrl, videoPrimaryIndex: 1, videoResults: [{ url: old }, { id: taskId, url: videoUrl }] })
})

it('有图也不能跳过未出图资产，一次列全资产名且不自动补跑或清除未知回执', async () => {
  const { get, run, data, save } = fixture()
  const confirm = vi.fn(() => false)
  vi.stubGlobal('window', { confirm })
  data.freeformVideoUnconfirmed = true
  Object.assign(get().nodes[3].data, { imageUrl: ' ', label: '角色', assetName: '林岚', prompt: '描述' })
  Object.assign(get().nodes[0].data, { imageUrl: null, label: '旧仓库' })
  Object.assign(get().nodes[5].data, { kind: 'imageEdit', imageUrl: '', assetName: '怀表' })
  await run()
  expect(data.lastError).toContain('林岚、旧仓库、怀表')
  expect(data).toMatchObject({ status: 'error', freeformVideoUnconfirmed: true, videoUrl: old })
  expect(confirm).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each(['/upload/role.png', 'blob:local', 'data:image/png;base64,AA', 'https://', 'https://user@example.org/a'])('不静默过滤无效图址 %s', async imageUrl => {
  const { get, run, data, save } = fixture()
  Object.assign(get().nodes[1].data, { imageUrl, assetName: '角色甲' })
  await run()
  expect(data.lastError).toContain('角色甲')
  expect(save).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('未指定图位按连线顺序去重，保留选中主图签名并忽略文本', async () => {
  const { get, run, data } = fixture()
  delete data.upstreamReferenceOrder
  const url = 'https://example.org/a?sig=AB%2Bc'
  Object.assign(get().nodes[0].data, { imageResults: [{ url: old }, { url }], imagePrimaryIndex: 1 })
  Object.assign(get().nodes[5].data, { kind: 'text', imageUrl: '' })
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId, pending: false, videoUrl }))
  await run()
  expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).refImages).toEqual([url, 'https://example.org/b', 'https://example.org/a', 'https://example.org/c'])
})

it('保存期间丢图也不提交', async () => {
  const { get, run, data } = fixture()
  const running = run()
  Object.assign(get().nodes[0].data, { imageUrl: '', label: '场景甲' })
  await running
  expect(data.lastError).toContain('场景甲')
  expect(fetchMock).not.toHaveBeenCalled()
})

it('云端版本冲突或未保存指定节点时不提交', async () => {
  const { save, run, data, canvas } = fixture()
  save.mockRejectedValueOnce(new Error('版本冲突'))
  await run()
  expect(data.lastError).toBe('版本冲突')
  save.mockResolvedValueOnce({ ...canvas, flow: { ...canvas.flow, nodes: [] } })
  await run()
  expect(data.status).toBe('error')
  expect(fetchMock).not.toHaveBeenCalled()
})

it('任务号不匹配时保留旧视频，再次点击只续查同一任务', async () => {
  const { run, data } = fixture()
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId: '2', pending: false, videoUrl }))
    .mockResolvedValueOnce(response({ taskId, pending: false, videoUrl }))
  await run()
  expect(data).toMatchObject({ status: 'error', videoUrl: old, freeformVideoPending: true })
  await run()
  expect(fetchMock.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET', 'GET'])
  expect(data.status).toBe('success')
})

it('回执未知时不重发，需明确确认再次计费', async () => {
  const { run, data } = fixture()
  vi.stubGlobal('window', { confirm: () => false })
  fetchMock.mockResolvedValueOnce(response({ taskId: 123 }))
  await run()
  await run()
  expect(data).toMatchObject({ status: 'error', videoUrl: old, freeformVideoUnconfirmed: true })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('本地草稿与保存中切换画布不发起请求', async () => {
  const { run, data } = fixture()
  const running = run()
  unbind?.()
  await running
  await run()
  expect(fetchMock).not.toHaveBeenCalled()
  expect(data.lastError).toContain('云端画布')
})

it('已保存的待完成任务挂载时只查询，不受旧产物影响', async () => {
  const { data, canvas, save, get } = fixture()
  unbind?.()
  Object.assign(data, { videoTaskId: taskId, freeformVideoPending: true, canvasNodeAssetId: 8 })
  fetchMock.mockResolvedValueOnce(response({ taskId, pending: false, videoUrl }))
  unbind = bindFreeformVideoCanvas(canvas, save, get)
  await vi.waitFor(() => expect(data.status).toBe('success'))
  expect(save).not.toHaveBeenCalled()
  expect(fetchMock.mock.calls.map(([, options]) => options?.method)).toEqual(['GET'])
})

it('明确失败时显示后端原因，保留既有视频', async () => {
  const { run, data } = fixture()
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(Response.json({ code: 500, msg: '媒体任务失败' }))
  await run()
  expect(data).toMatchObject({ status: 'error', lastError: '媒体任务失败', videoUrl: old, freeformVideoPending: false })
})
