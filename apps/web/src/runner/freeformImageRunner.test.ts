import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Node } from '@xyflow/react'
import type { CloudCanvas } from '../projects/freeformRun'
import { bindFreeformImageCanvas, runFreeformImage } from './freeformImageRunner'

vi.mock('../ui/toast', () => ({ toast: vi.fn() }))
vi.mock('../canvas/i18n', () => ({ $: (text: string) => text }))
const taskId = '9223372036854775807'
const old = 'https://example.org/old.png'
const imageUrl = 'https://example.org/new.png'
const response = (data: unknown) => Response.json({ code: 200, data })
const fetchMock = vi.fn<[string, RequestInit], Promise<Response>>()
let unbind: (() => void) | undefined
beforeEach(() => {
  window.history.replaceState({}, '', '/canvas/?free=1')
  vi.stubGlobal('document', { cookie: '' })
  vi.stubGlobal('fetch', fetchMock.mockReset())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  unbind?.()
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** 只模拟画布状态和云端回包，绝不调用真实服务。 */
function fixture() {
  const position = { x: 0, y: 0 }
  const data: Record<string, unknown> = { kind: 'image', prompt: '角色图', imageModel: '94', aspect: '16:9',
    imageResolution: '2k', imageUrl: old, imageResults: [{ url: old, title: '旧图' }], imagePrimaryIndex: 0,
    upstreamReferenceOrder: ['3', '0', '1', '2', '4', '5'] }
  const inputs: Node[] = ['a', 'b', 'a', 'b', 'c', 'd'].map((name, index) => ({ id: String(index), position,
    data: { kind: 'image', imageUrl: name && 'https://example.org/' + name } }))
  const nodes = [...inputs, { id: 'i', data, position }]
  const edges = inputs.map(({ id }) => ({ id, source: id, target: 'i' }))
  const canvas: CloudCanvas = { canvasId: '123', editable: true, version: 1, name: '测试',
    flow: { nodes, edges, viewport: { ...position, zoom: 1 } } }
  const save = vi.fn(async () => structuredClone(canvas))
  const get = () => ({ nodes, edges, appendLog: vi.fn(),
    updateNodeData: (_: string, patch: Record<string, unknown>) => Object.assign(data, patch),
    setNodeStatus: (_: string, status: string, patch?: Record<string, unknown>) => Object.assign(data, { status }, patch),
  })
  unbind = bindFreeformImageCanvas(canvas, save, get)
  return { data, save, canvas, get, run: () => runFreeformImage('i', get) }
}

it('先保存，连续点击只提交一次，全量图位按序去重后轮询并保留旧产物', async () => {
  vi.useFakeTimers()
  const { data, save, run } = fixture()
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId, pending: true }))
    .mockResolvedValueOnce(response({ taskId, pending: false, imageUrl }))
  const running = run()
  expect(fetchMock).not.toHaveBeenCalled()
  await run()
  await vi.advanceTimersByTimeAsync(3000)
  await running
  expect(save).toHaveBeenCalledTimes(2)
  expect(data.canvasNodeAssetId).toEqual(expect.any(Number))
  expect(fetchMock).toHaveBeenCalledTimes(3)
  const [path, options] = fetchMock.mock.calls[0]
  expect(path).toBe('/api/canvas/freeform/canvases/123/imageNode/submit')
  expect(options?.method).toBe('POST')
  expect(JSON.parse(String(options?.body))).toEqual({ nodeId: 'i', canvasNodeAssetId: data.canvasNodeAssetId,
    imageAppId: '94', ratio: '16:9', resolution: '2k', prompt: '角色图',
    refImages: ['b', 'a', 'c', 'd'].map(name => 'https://example.org/' + name) })
  expect(fetchMock.mock.calls[2][0]).toBe('/api/canvas/freeform/canvases/123/imageNode/tasks/' + taskId)
  expect(data).toMatchObject({ status: 'success', imageUrl, imagePrimaryIndex: 1,
    freeformImageTaskId: taskId, freeformImagePending: false,
    imageResults: [{ url: old, title: '旧图' }, { id: taskId, url: imageUrl }] })
})

it('无 aspect 的新图片节点按 UI 默认 16:9 补齐、写回并保存后再提交', async () => {
  const { data, run, save } = fixture()
  delete data.aspect
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId, pending: false, imageUrl }))
  await run()
  expect(data.aspect).toBe('16:9')
  expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).ratio).toBe('16:9')
  const saved = await save.mock.results[0].value
  expect(saved.flow.nodes.find((node: Node) => node.id === 'i')?.data.aspect).toBe('16:9')
})

it('提交回执后立刻保存 taskId，刷新可据此续查', async () => {
  const { data, run, save } = fixture()
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId, pending: false, imageUrl }))
  await run()
  const persisted = await save.mock.results[1].value
  expect(persisted.flow.nodes.find((node: Node) => node.id === 'i')?.data)
    .toMatchObject({ freeformImageTaskId: taskId, freeformImagePending: true })
  expect(data.freeformImageTaskId).toBe(taskId)
})

it('新建节点缺分辨率时取所选模型的首个分辨率并写回', async () => {
  const { data, run } = fixture()
  data.imageResolution = ''
  fetchMock.mockResolvedValueOnce(response([{ value: '94', label: 'GptImage2', resolutions: ['2k'], others: { supportedRatios: ['16:9'] } }]))
    .mockResolvedValueOnce(response({ taskId }))
    .mockResolvedValueOnce(response({ taskId, pending: false, imageUrl }))
  await run()
  expect(data.imageResolution).toBe('2k')
  expect(JSON.parse(String(fetchMock.mock.calls[1][1].body)).resolution).toBe('2k')
})

it('图片模型缺失时明确失败且不提交', async () => {
  const { data, run, save } = fixture()
  data.imageModel = ''
  await run()
  expect(data.lastError).toContain('请检查图片模型、画幅和分辨率')
  expect(save).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('只有 image 节点会走图片 runner', async () => {
  const { data, run } = fixture()
  data.kind = 'video'
  await run()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('不静默过滤上游无效图址，一次列全资产名且不自动补跑', async () => {
  const { get, run, data, save } = fixture()
  Object.assign(get().nodes[3].data, { imageUrl: ' ', label: '角色', assetName: '林岚' })
  Object.assign(get().nodes[0].data, { imageUrl: null, label: '旧仓库' })
  Object.assign(get().nodes[5].data, { imageUrl: '', assetName: '怀表' })
  await run()
  expect(data.lastError).toContain('林岚、旧仓库、怀表')
  expect(data).toMatchObject({ status: 'error', imageUrl: old })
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
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId, pending: false, imageUrl }))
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

it('任务号不匹配时保留旧图，再次点击只续查同一任务', async () => {
  const { run, data } = fixture()
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId: '2', pending: false, imageUrl }))
    .mockResolvedValueOnce(response({ taskId, pending: false, imageUrl }))
  await run()
  expect(data).toMatchObject({ status: 'error', imageUrl: old, freeformImagePending: true })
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
  expect(data).toMatchObject({ status: 'error', imageUrl: old, freeformImageUnconfirmed: true })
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
  Object.assign(data, { freeformImageTaskId: taskId, freeformImagePending: true, canvasNodeAssetId: 8 })
  fetchMock.mockResolvedValueOnce(response({ taskId, pending: false, imageUrl }))
  unbind = bindFreeformImageCanvas(canvas, save, get)
  await vi.waitFor(() => expect(data.status).toBe('success'))
  expect(save).not.toHaveBeenCalled()
  expect(fetchMock.mock.calls.map(([, options]) => options?.method)).toEqual(['GET'])
  expect(data).toMatchObject({ imageUrl, imagePrimaryIndex: 1 })
})

it('明确失败时显示后端原因，保留既有图片', async () => {
  const { run, data } = fixture()
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(Response.json({ code: 500, msg: '媒体任务失败' }))
  await run()
  expect(data).toMatchObject({ status: 'error', lastError: '媒体任务失败', imageUrl: old, freeformImagePending: false })
})

it('完成时同一图片地址不重复追加历史', async () => {
  const { run, data } = fixture()
  fetchMock.mockResolvedValueOnce(response({ taskId })).mockResolvedValueOnce(response({ taskId, pending: false, imageUrl: old }))
  await run()
  expect(data.imageResults).toEqual([{ url: old, title: '旧图' }])
  expect(data.imagePrimaryIndex).toBe(0)
})
