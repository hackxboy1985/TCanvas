import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, waitFor, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { usePromptEditorAdmin } from '../auth/usePromptEditorAdmin'
import FreeformCanvasApp from './FreeformCanvasApp'
import { getCanvas, createCanvas, deleteCanvas, resolveRunCanvas, type CanvasFlow } from './freeformRun'
import { createCanvas as createLibraryCanvas } from './freeformCloudLibrary'

vi.mock('../canvas/i18n', () => ({ $: (message: string) => message, $t: (message: string) => message }))

const draft = vi.hoisted(() => ({
  graph: { nodes: [], edges: [] } as Pick<CanvasFlow, 'nodes' | 'edges'>,
  restore: vi.fn(), save: vi.fn(), subscribe: vi.fn(), load: vi.fn(), clearSelection: vi.fn(),
}))
vi.mock('../canvas/store', () => ({
  restoreFromLocalStorage: draft.restore,
  persistToLocalStorage: draft.save,
  useRFStore: Object.assign((selector: (state: object) => unknown) => selector({
    load: draft.load, clearSelection: draft.clearSelection, addNode: vi.fn(),
  }), {
    subscribe: draft.subscribe, setState: vi.fn(),
    getState: () => ({ ...draft.graph, clearSelection: draft.clearSelection, load: draft.load }),
  }),
}))
vi.mock('../api/lens', () => ({ getLensCurrentUserId: vi.fn(async () => '42') }))
vi.mock('../auth/usePromptEditorAdmin', () => ({ usePromptEditorAdmin: vi.fn(() => true) }))
vi.mock('./useFreeformSplit', () => ({ useFreeformSplit: () => ({}) }))
vi.mock('../canvas/Canvas', async () => ({ default: (await import('react')).forwardRef(() => null) }))
vi.mock('../ui/ParamModal', () => ({ default: () => null }))
vi.mock('../ui/PreviewModal', () => ({ default: () => null }))
vi.mock('../ui/toast', () => ({ ToastHost: () => null }))
vi.mock('../ui/uiStore', () => ({ useUIStore: { getState: () => ({ setRestoreViewport: vi.fn() }), subscribe: () => () => undefined } }))
vi.mock('@xyflow/react', () => ({
  ReactFlow: ({ nodes, nodesDraggable, nodesConnectable, elementsSelectable, deleteKeyCode, fitView, fitViewOptions, children }: {
    nodes: { id: string }[]; nodesDraggable: boolean; nodesConnectable: boolean; elementsSelectable: boolean
    deleteKeyCode: null; fitView: boolean; fitViewOptions: { padding: number; maxZoom: number }; children: ReactNode
  }) => <div data-testid="snapshot" data-preview={JSON.stringify({ nodesDraggable, nodesConnectable, elementsSelectable, deleteKeyCode, fitView, fitViewOptions })}>{nodes.map(node => node.id)}{children}</div>,
  Controls: () => null,
  Handle: () => null,
  Position: { Left: 'left', Right: 'right' },
}))

const runId = '84881101-e815-4f48-86ff-b592b4b603cd'
const flow = {
  nodes: [{ id: 'shot', position: { x: 12, y: 8 }, data: { kind: 'image', prompt: '镜头一' }, draggable: true }],
  edges: [], viewport: { x: 20, y: 20, zoom: 0.5 },
}
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const item = { canvasId: '9123456789012345678', version: 3, name: '画布一' }
const path = '/api/canvas/freeform/canvases/' + item.canvasId
const success = (editable = true, version = 3) => response({ code: 200, data: { ...item, version, editable, flow } })
function renderCanvas(search: string) {
  window.history.replaceState({}, '', '/canvas/' + search)
  return render(<MantineProvider><FreeformCanvasApp /></MantineProvider>)
}

afterEach(() => {
  cleanup()
  vi.mocked(usePromptEditorAdmin).mockReturnValue(true)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  document.cookie = 'Admin-Token=; Max-Age=0; Path=/'
})

function setupEditor() {
  draft.subscribe.mockReturnValue(() => undefined)
  draft.load.mockImplementation((input: CanvasFlow) => { draft.graph = input })
}
function leaving() {
  return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
}

describe('同一云端画布', () => {
  it('宿主仅读取已保存版本，刷新再次校验画布、版本及请求期间的本地编辑', async () => {
    setupEditor()
    vi.stubGlobal('parent', {})
    let finish!: (response: Response) => void
    const fetch = vi.fn().mockResolvedValueOnce(success()).mockResolvedValueOnce(success(true, 4))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    vi.stubGlobal('fetch', fetch)
    const { unmount } = renderCanvas('?free=1&canvasId=' + item.canvasId)
    await screen.findByText('保存到云端')
    const bridge = window.lensFreeCanvas!
    expect(bridge.current()).toEqual({ freeCanvasId: item.canvasId, freeCanvasVersion: 3 })
    expect(bridge.refresh('12', 3)).toBe(false)
    expect(bridge.refresh(item.canvasId, 2)).toBe(false)
    const loaded = vi.fn()
    await act(async () => { expect(bridge.refresh(item.canvasId, 3, loaded)).toBe(true) })
    expect(window.lensFreeCanvas?.current()?.freeCanvasVersion).toBe(4)
    expect(loaded).toHaveBeenCalledTimes(1)
    expect(bridge.refresh(item.canvasId, 3)).toBe(false)
    await act(async () => { expect(window.lensFreeCanvas?.refresh(item.canvasId, 4, loaded)).toBe(true) })
    draft.graph = { nodes: [], edges: [] }
    expect(window.lensFreeCanvas?.current()).toBeNull()
    expect(window.lensFreeCanvas?.refresh(item.canvasId, 4)).toBe(false)
    await act(async () => { finish(success(true, 5)) })
    expect(loaded).toHaveBeenCalledTimes(1)
    expect(draft.load).toHaveBeenCalledTimes(2)
    expect(leaving()).toBe(true)
    unmount()
    expect(window.lensFreeCanvas).toBeUndefined()
  })

  it('任务只取画布编号，保留语言，使用服务端最新画布', async () => {
    document.cookie = 'Admin-Token=lens%20token; Path=/'
    const fetch = vi.fn().mockResolvedValueOnce(response({ code: 200, data: item })).mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    setupEditor()
    const { unmount } = renderCanvas('?free=1&lang=en&runId=' + runId)
    await screen.findByText('保存到云端')
    expect(fetch).toHaveBeenNthCalledWith(1, '/api/canvas/freeform/runs/' + runId, expect.objectContaining({
      method: 'GET', cache: 'no-store', headers: { Authorization: 'Bearer lens token' },
    }))
    expect(fetch).toHaveBeenNthCalledWith(2, path, expect.objectContaining({ method: 'GET' }))
    expect(window.location.search).toBe('?free=1&lang=en&canvasId=' + item.canvasId)
    expect(draft.load).toHaveBeenCalledWith(flow)
    window.dispatchEvent(new Event('pagehide'))
    unmount()
    expect(draft.restore).not.toHaveBeenCalled()
    expect(draft.save).not.toHaveBeenCalled()
  })

  it('只读期间轮询，开放编辑后不覆盖编辑区', async () => {
    vi.useFakeTimers()
    setupEditor()
    const fetch = vi.fn().mockResolvedValueOnce(success(false)).mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    await act(async () => { renderCanvas('?free=1&canvasId=' + item.canvasId) })
    const preview = screen.getByTestId('snapshot')
    expect(preview.textContent).toBe('shot')
    expect(JSON.parse(preview.dataset.preview || '')).toEqual({
      nodesDraggable: false, nodesConnectable: false, elementsSelectable: false, deleteKeyCode: null,
      fitView: true, fitViewOptions: { padding: 0.16, maxZoom: 1.25 },
    })
    expect(draft.load).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(screen.getByText('保存到云端')).toBeDefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('手动保存最新图与版本，离页立即识别未保存修改', async () => {
    setupEditor()
    const fetch = vi.fn().mockResolvedValueOnce(success()).mockResolvedValueOnce(success(true, 5)).mockResolvedValueOnce(success(true, 6))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    const save = await screen.findByText('保存到云端')
    expect(leaving()).toBe(false)
    const changed = { ...flow, nodes: [{ ...flow.nodes[0], data: { prompt: '已修改', taskId: 12 }, position: { x: 5, y: 8 } }] }
    draft.graph = changed
    expect(leaving()).toBe(true)
    await act(async () => { fireEvent.click(save) })
    expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'POST', body: JSON.stringify({ version: 3, flow: changed }) }))
    expect(leaving()).toBe(false)
    draft.graph = { nodes: [], edges: [] }
    await act(async () => { fireEvent.click(save) })
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ version: 5, flow: { ...flow, nodes: [] } })
  })

  it('冲突保留修改且不自动覆盖', async () => {
    setupEditor()
    const fetch = vi.fn().mockResolvedValueOnce(success()).mockResolvedValueOnce(response({ code: 409 }))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    const save = await screen.findByText('保存到云端')
    draft.graph = { nodes: [], edges: [] }
    fireEvent.click(save)
    await screen.findByText(/版本冲突/)
    expect(leaving()).toBe(true)
    expect(draft.load).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('错误编号、返回错误画布及异常响应都不读取本机草稿', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(success()).mockResolvedValueOnce(response({ code: 403, msg: '没有权限' }))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await expect(resolveRunCanvas('', signal)).rejects.toThrow()
    await expect(getCanvas('../other', signal)).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
    await expect(getCanvas('other', signal)).rejects.toThrow()
    renderCanvas('?free=1&canvasId=99')
    await screen.findByText('没有权限')
    expect(draft.restore).not.toHaveBeenCalled()
    expect(draft.save).not.toHaveBeenCalled()
  })

  it('新建与软删除使用完整画布和版本号', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(success()).mockResolvedValueOnce(response({ code: 200 }))
    vi.stubGlobal('fetch', fetch)
    const created = await createCanvas(item.name, flow)
    expect(fetch).toHaveBeenNthCalledWith(1, '/api/canvas/freeform/canvases', expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: item.name, flow }) }))
    await deleteCanvas(created)
    expect(fetch).toHaveBeenNthCalledWith(2, path + '?version=3', expect.objectContaining({ method: 'DELETE' }))
  })

  it('按字符串组编号筛选，保留同名集和未分组画布，删除末项后回到全部', async () => {
    setupEditor()
    const first = { ...item, projectGroupId: '9007199254740992', projectGroupName: ' 春天 ', episodeName: '第一集' }
    const second = { ...first, canvasId: '22' }
    const third = { ...first, canvasId: '33', projectGroupId: '9007199254740993', projectGroupName: '秋天' }
    const fourth = { ...item, canvasId: '44', projectGroupId: null, projectGroupName: null }
    const fetch = vi.fn().mockResolvedValueOnce(response({ code: 200, data: [first, third, second, fourth] }))
      .mockResolvedValueOnce(response({ code: 200 }))
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderCanvas('?free=1')
    fireEvent.click(await screen.findByText('云端画布'))
    const filter = await screen.findByLabelText('筛选分组')
    expect(screen.getAllByText('第一集')).toHaveLength(3)
    expect(screen.getByText('分组：春天 (2)')).toBeTruthy()
    fireEvent.change(filter, { target: { value: first.projectGroupId } })
    expect(screen.getAllByText('第一集')).toHaveLength(2)
    expect(screen.getByText('画布编号：' + item.canvasId)).toBeTruthy()
    expect(screen.getByText('画布编号：22')).toBeTruthy()
    fireEvent.change(filter, { target: { value: 'ungrouped' } })
    expect(screen.getByText('画布编号：44')).toBeTruthy()
    expect(screen.queryByText('第一集')).toBeNull()
    fireEvent.change(filter, { target: { value: third.projectGroupId } })
    expect(fetch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('删除'))
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('第一集 · 33'))
    await waitFor(() => expect(screen.getAllByText('第一集')).toHaveLength(2))
    expect(screen.queryByText('画布编号：33')).toBeNull()
  })

  it('分组与名称去空白后校验，创建只发送组名、原 name 和空画布', async () => {
    setupEditor()
    const fetch = vi.fn().mockResolvedValueOnce(response({ code: 200, data: [] }))
      .mockResolvedValueOnce(response({ code: 400, msg: '创建被拒绝' }))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1')
    fireEvent.click(await screen.findByText('云端画布'))
    const name = await screen.findByLabelText('画布名称')
    const group = screen.getByLabelText('分组（选填）', { selector: 'input' })
    const create = screen.getByRole('button', { name: '新建空白画布' })
    const title = '集'.repeat(255)
    const series = '剧'.repeat(100)
    fireEvent.change(name, { target: { value: title + '集' } })
    expect(create.hasAttribute('disabled')).toBe(true)
    fireEvent.change(name, { target: { value: ' ' + title + ' ' } })
    fireEvent.change(group, { target: { value: series + '剧' } })
    expect(create.hasAttribute('disabled')).toBe(true)
    fireEvent.change(group, { target: { value: ' ' + series + ' ' } })
    fireEvent.click(create)
    await screen.findByText('创建被拒绝')
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ name: title, projectGroupName: series,
      flow: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } })
  })

  it('空白组名不发字段，创建响应保留组编号和集名', async () => {
    const data = { ...item, episodeName: '第二集', projectGroupName: '春天', projectGroupId: '9223372036854775807', editable: true, flow }
    const fetch = vi.fn().mockResolvedValueOnce(success()).mockResolvedValueOnce(response({ code: 200, data }))
    vi.stubGlobal('fetch', fetch)
    await createLibraryCanvas(' 画布一 ', flow, '  ')
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ name: item.name, flow })
    expect(await createLibraryCanvas('第二集', flow, '春天')).toMatchObject({ episodeName: data.episodeName, projectGroupId: data.projectGroupId, projectGroupName: data.projectGroupName })
  })

  it('本地入口按账号恢复草稿，打开列表和确认删除', async () => {
    setupEditor()
    const fetch = vi.fn().mockResolvedValueOnce(response({ code: 200, data: [item] })).mockResolvedValueOnce(response({ code: 200 }))
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    const { unmount } = renderCanvas('?free=1&lang=zh')
    fireEvent.click(await screen.findByText('云端画布'))
    const link = await screen.findByText(item.name)
    expect(link.getAttribute('href')).toBe('/canvas/?free=1&lang=zh&canvasId=' + item.canvasId)
    fireEvent.click(screen.getByText('删除'))
    expect(fetch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('删除'))
    await waitFor(() => expect(screen.queryByText(item.name)).toBeNull())
    unmount()
    expect(draft.restore).toHaveBeenCalledWith('lens_freeform_canvas_v1:42')
    expect(draft.save).toHaveBeenCalledWith('lens_freeform_canvas_v1:42')
  })

  const task = { runId, status: 'RUNNING', stage: 'DECIDING', entryKey: 'film', skillKey: 'custom' }
  const sessionPath = '/api/canvas/freeform/runs/' + runId
  const history = {
    sessionId: 's', canViewDetails: true, status: 'RUNNING', stage: 'DECIDING', revision: 7, canCancel: true, canRestart: false,
    events: [
      { id: '1', attemptId: 'a', at: 1000, role: 'status', content: '上次已停止' },
      { id: '2', attemptId: 'b', at: 2000, role: 'call', content: '内容'.repeat(300), tool: '读取画布' },
    ],
  }
  const finished = { ...history, status: 'SUCCESS', stage: 'SUCCESS', canCancel: false, canRestart: true }
  const ok = (data: unknown) => response({ code: 200, data })
  const taskCanvas = (editable: boolean) => ok({ ...item, editable, flow, task: editable ? { ...task, status: 'SUCCESS', stage: 'SUCCESS' } : task })

  it('管理员在无执行详情权限时可见取消终态与停止原因，不把取消显示为失败或待核对', async () => {
    setupEditor()
    const cancelled = { status: 'CANCELLED', stage: 'CANCELLED', errorCode: 'STALE_ERROR' }
    const fetch = vi.fn()
      .mockResolvedValueOnce(ok({ ...item, editable: true, flow, task: { ...task, ...cancelled } }))
      .mockResolvedValueOnce(ok({ ...finished, ...cancelled, canViewDetails: false, canRestart: false,
        events: [{ id: 'stop', role: 'status', attemptId: 'a', at: 1000, content: '任务由管理员停止' }],
      }))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    await screen.findByText('任务已取消')
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('任务由管理员停止')
    expect(screen.getByText('已取消')).toBeDefined()
    expect(screen.getByText(/轮.*已取消/)).toBeDefined()
    expect(screen.queryByText(/执行失败|待核对|状态不明|CANCELLED|STALE_ERROR|错误码/)).toBeNull()
    expect(screen.queryByText('执行详情')).toBeNull()
    expect(screen.queryByText('停止任务')).toBeNull()
  })

  it.each(['FAILED', 'UNKNOWN', 'SUCCESS', 'RUNNING'])('画布与会话只展示当前有效错误码，历史码与原文独立保留：%s', async status => {
    setupEditor()
    const current = { status, stage: status, errorCode: 'STEP_LIMIT' }
    const events = [
      { id: 'old', attemptId: 'a', at: 100, role: 'status', content: '前一轮执行已停止', errorCode: 'DEADLINE' },
      { id: 'tool', attemptId: 'b', at: 200, role: 'error', content: '工具不可用', errorCode: 'UNAVAILABLE' },
      { id: 'raw', attemptId: 'b', at: 300, role: 'error', content: 'TOOL_ERROR', errorCode: 'TOOL_ERROR' },
    ]
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(ok({ ...item, editable: true, flow, task: { ...task, ...current } }))
      .mockResolvedValueOnce(ok({ ...finished, ...current, events, canViewDetails: false })))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('查看参数'))
    await screen.findByText('任务状态')
    const visible = status === 'FAILED' || status === 'UNKNOWN'
    expect(screen.queryAllByText('STEP_LIMIT')).toHaveLength(visible ? 1 : 0)
    fireEvent.click(screen.getByText('会话历史'))
    await screen.findByText('工具不可用')
    expect(screen.getByText('DEADLINE')).toBeDefined()
    expect(screen.getByText('UNAVAILABLE')).toBeDefined()
    expect(screen.getAllByText('TOOL_ERROR')).toHaveLength(1)
    expect(screen.queryAllByText('STEP_LIMIT')).toHaveLength(visible ? 2 : 0)
  })

  it.each([false, true])('停止事件独立展示业务编号，内部关联只在授权详情展示：%s', async canViewDetails => {
    setupEditor()
    const events = [{ id: 'stop', attemptId: 'try-x', role: 'status', at: 1000, content: '外部操作结果未确认',
      errorCode: 'OPERATION_UNCONFIRMED', tool: '生成视频', taskIds: ['101', '102'], operationId: 'op-secret',
      phase: 'DISPATCH', callId: 'call-secret', claimVersion: 3 }]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok({
      ...finished, status: 'FAILED', stage: 'FAILED', canViewDetails, events,
    })))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('外部操作结果未确认')
    expect(screen.getByText(/状态 · 生成视频/)).toBeDefined()
    expect(screen.getByText('OPERATION_UNCONFIRMED')).toBeDefined()
    expect(screen.getByText('业务任务号 · 101, 102')).toBeDefined()
    expect(screen.queryByText(/op-secret|call-secret|try-x|DISPATCH|领取版本|工具调用|任务结果/)).toBeNull()
    if (canViewDetails) {
      fireEvent.click(screen.getByText('执行详情'))
      for (const text of ['操作编号 · op-secret', '调用编号 · call-secret', '轮次编号 · try-x', '执行阶段 · DISPATCH', '领取版本 · 3']) {
        expect(screen.getByText(text)).toBeDefined()
      }
    }
  })

  it.each([false, true])('交付回执未确认时仅管理员详情可查交付编号，不误报任务失败：%s', async canViewDetails => {
    setupEditor()
    const events = [{ id: 'verify', attemptId: 'a', role: 'status', at: 1000, content: '交付回执未确认',
      deliveryId: 'delivery-private', errorCode: 'DELIVERY_UNCONFIRMED' }]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok({
      ...finished, canViewDetails, events,
    })))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('交付回执未确认')
    expect(screen.getByText('DELIVERY_UNCONFIRMED')).toBeDefined()
    expect(screen.queryByText(/delivery-private|执行失败|交付编号/)).toBeNull()
    if (canViewDetails) {
      fireEvent.click(screen.getByText('执行详情'))
      expect(screen.getByText('交付编号 · delivery-private')).toBeDefined()
    }
  })

  it.each([false, true])('仅管理员详情定位同轮实际失败的第二个远程调用，框架错误不冒充工具：%s', async canViewDetails => {
    setupEditor()
    const base = { attemptId: 'round-a', at: 1000 }
    const events = [
      { ...base, id: 'first', role: 'result', tool: '查询画布', providerKind: 'remote', toolKey: 'gycanvas_flow_get',
        callId: 'call-a', operationId: 'op-a', content: '查询成功' },
      { ...base, id: 'second', role: 'status', tool: '生成视频', providerKind: 'remote', toolKey: 'gycanvas_free_node_submit',
        callId: 'call-b', operationId: 'op-b', content: '外部操作结果未确认', errorCode: 'OPERATION_UNCONFIRMED' },
      { ...base, id: 'phase', role: 'status', module: 'executor', method: 'parseDecision',
        errorCode: 'INVALID_DECISION', content: '决策格式错误' },
    ]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok({
      ...finished, status: 'FAILED', stage: 'FAILED', canViewDetails, events,
    })))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('决策格式错误')
    expect(screen.getByText(/状态 · 生成视频/)).toBeDefined()
    expect(screen.queryByText(/RemoteTools|gycanvas_|executor|parseDecision|call-b|op-b/)).toBeNull()
    if (!canViewDetails) return
    fireEvent.click(screen.getByText('执行详情'))
    const failed = screen.getByText('OPERATION_UNCONFIRMED').closest('.freeform-session-event')?.textContent
    for (const text of ['RemoteTools', 'gycanvas_free_node_submit', 'call-b', 'op-b']) expect(failed).toContain(text)
    expect(failed).not.toMatch(/gycanvas_flow_get|call-a|op-a/)
    const framework = screen.getByText('INVALID_DECISION').closest('.freeform-session-event')?.textContent
    expect(framework).toContain('executor')
    expect(framework).toContain('parseDecision')
    expect(framework).not.toMatch(/RemoteTools|gycanvas_|FC 方法|MCP|LOCAL/)
  })

  it.each([false, true])('用户任务编号仅取已授权字段，不从正文提取，不当作队列任务：%s', async canViewDetails => {
    setupEditor()
    const events = [{ id: 'stop', attemptId: 'try-y', role: 'status', at: 1000, content: '外部操作结果未确认',
      userTaskId: '9007199254740993', errorCode: 'OPERATION_UNCONFIRMED' },
    { id: 'other', attemptId: 'try-y', role: 'status', at: 1001, content: JSON.stringify({ userTaskId: 'fake' }) }]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok({
      ...finished, status: 'FAILED', stage: 'FAILED', canViewDetails, events,
    })))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('用户任务号 · 9007199254740993')
    if (canViewDetails) fireEvent.click(screen.getByText('执行详情'))
    expect(screen.getByText('用户任务号 · 9007199254740993')).toBeDefined()
    expect(screen.queryByText(/用户任务号 · fake|业务任务号|工具调用|任务结果/)).toBeNull()
  })

  it('整单事件不虚构执行轮次或任务号，核对阶段不显示为失败', async () => {
    setupEditor()
    const events = [{ id: 'state', attemptId: '_long_run', role: 'status', at: 1000, content: '正在核对外部请求' }]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok({
      ...history, stage: 'CHECKING', canViewDetails: false, events,
    })))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('正在核对外部请求')
    expect(screen.getByText(/整单状态/)).toBeDefined()
    expect(screen.getByText('执行中 · 正在核对')).toBeDefined()
    expect(screen.queryByText(/_long_run|错误码|第 .*轮|执行失败|工具调用|任务结果|业务任务号/)).toBeNull()
  })

  it.each([false, true])('同源只读会话按轮次与调用关联多项任务，详情权限 %s', async canViewDetails => {
    setupEditor()
    const call = { attemptId: 'a', callId: 'c', tool: '生成画面', at: 1020 }
    const events = [
      { id: 'u', attemptId: 'a', role: 'user', at: 1000, content: canViewDetails ? JSON.stringify({ prompt: '画一幅画', context: '内部上下文' }) : '画一幅画', taskId: null, taskType: null, eventType: null },
      { id: 's', attemptId: 'a', role: 'system', at: 1001, content: '真实提示' },
      { id: 'm', attemptId: 'a', role: 'model', at: 1002, content: 'model-X' },
      { ...call, id: 'c', role: 'call', content: '原始入参' },
      { ...call, id: 't', role: 'tool', content: '开始调用工具' },
      { ...call, id: 'sub', role: 'status', taskId: '9123456789012345678', eventType: 'TASK_SUBMITTED', content: '已入队' },
      { ...call, id: 'r', role: 'result', at: 1120, taskId: '9123456789012345678', taskType: 'image', eventType: 'TASK_COMPLETED',
        content: JSON.stringify({ status: 'SUCCESS', fileUrl: 'https://example.com/image' }) },
      { ...call, id: 'v', role: 'result', taskId: '2', taskType: 'video', eventType: 'TASK_FAILED', errorCode: 'TASK_ERROR',
        content: JSON.stringify({ queueId: '2', reason: '生成失败', fileUrl: 'javascript:alert(1)' }) },
      { id: 'a', role: 'assistant', attemptId: 'a', at: 1200, content: '已返回画面' },
      { ...call, id: 'c2', attemptId: 'b', role: 'call', content: '第二轮参数' },
      { ...call, id: 'out', attemptId: 'b', role: 'result', content: '原始出参' },
      { id: 'e', role: 'error', attemptId: 'b', at: 1300, content: '异常记录' },
    ]
    const fetch = vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok({ ...finished, events, canViewDetails, canCancel: true }))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('画一幅画')
    expect(screen.getByText('已返回画面')).toBeDefined()
    const cards = screen.getAllByText('工具调用 · 生成画面')
    expect(cards).toHaveLength(2)
    expect(cards[0].closest('details')?.open).toBe(false)
    expect(screen.getByText(/#9123456789012345678/).closest('.freeform-session-operation')).toBe(cards[0].parentElement?.parentElement)
    expect(screen.getByText('生成失败')).toBeDefined()
    expect(screen.getAllByText('TASK_ERROR')).toHaveLength(1)
    expect(screen.getAllByText('查看结果').map(el => el.getAttribute('href'))).toEqual(['https://example.com/image'])
    expect(screen.getByText('异常记录')).toBeDefined()
    for (const text of ['真实提示', 'model-X', '原始入参']) expect(screen.queryByText(text)).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    if (canViewDetails) {
      fireEvent.click(screen.getByText('执行详情'))
      expect(screen.getAllByText('TASK_ERROR')).toHaveLength(1)
      for (const text of ['真实提示', 'model-X', '原始入参', '原始出参', '异常记录']) expect(screen.getByText(text)).toBeDefined()
      expect(screen.getByText(/耗时 100 ms/)).toBeDefined()
      fireEvent.click(screen.getByText('会话'))
      expect(screen.queryByText('真实提示')).toBeNull()
    } else {
      for (const text of ['执行详情', '停止任务', '重新发起']) expect(screen.queryByText(text)).toBeNull()
    }
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('会话按轮显示最新计划，执行详情可折叠查看每次真实结果', async () => {
    setupEditor()
    const plan = { attemptId: 'a', role: 'result', eventType: 'PLAN', callId: 'c', at: 1000 }
    const snapshot = (content: string) => JSON.stringify({ items: [{ content, status: 'pending', activeForm: '' }] })
    const events = [
      { ...plan, id: 'call', role: 'call', content: snapshot('计划入参') },
      { ...plan, id: 'first', content: snapshot('最早快照') },
      { ...plan, id: 'second', callId: 'd', content: snapshot('首轮计划') },
      { ...plan, id: 'latest', attemptId: 'b', content: JSON.stringify({ items: [
        { content: '读取素材', status: 'completed', activeForm: '正在读取' },
        { content: '生成分镜', status: 'in_progress', activeForm: '正在生成分镜' },
        { content: '导出', status: 'pending', activeForm: '' },
      ] }) },
      { ...plan, id: 'ordinary', attemptId: 'b', eventType: null, callId: 'other', tool: '其他操作', content: snapshot('普通出参') },
    ]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok({ ...finished, events, canViewDetails: true })))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    const latest = await screen.findByText('执行计划 · 已完成 1/3')
    expect(latest.closest('details')?.open).toBe(true)
    expect(screen.getByText('首轮计划')).toBeDefined()
    expect(screen.queryByText('最早快照')).toBeNull()
    expect(screen.queryByText(/计划入参/)).toBeNull()
    expect(screen.getByText('正在生成分镜')).toBeDefined()
    expect(screen.queryByText('正在读取')).toBeNull()
    expect(screen.getAllByText(/工具调用 ·/)).toHaveLength(1)
    expect(screen.getByText(snapshot('普通出参'))).toBeDefined()
    fireEvent.click(latest)
    expect(latest.closest('details')?.open).toBe(false)
    fireEvent.click(screen.getByText('执行详情'))
    expect(screen.getAllByText(/执行计划 · 已完成/)).toHaveLength(3)
    const first = screen.getByText('最早快照').closest('details')!
    expect(first.open).toBe(false)
    fireEvent.click(first.querySelector('summary')!)
    expect(first.open).toBe(true)
  })

  it.each([false, true])('摘要不预读，按调用加载纯文本并支持重试、折叠和取消，详情权限 %s', async canViewDetails => {
    setupEditor()
    const html = '<img src=x onerror=alert(1)>'
    const events = [{ id: 'r', role: 'result', attemptId: 'a/b', callId: 'c&1', at: 10, content: '结果摘要', resultType: 'OBJECT_STORAGE' }]
    const fetch = vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok({ ...finished, events, canViewDetails }))
      .mockResolvedValueOnce(response({ code: 403, msg: '无权访问' })).mockResolvedValueOnce(ok({ content: html }))
      .mockImplementationOnce(() => new Promise(() => {}))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('结果摘要')
    if (canViewDetails) fireEvent.click(screen.getByText('执行详情'))
    expect(fetch).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByText('展开查看完整结果'))
    await screen.findByText('无权访问')
    expect(fetch.mock.calls[2][0]).toBe('/api/lens/background-agent/results/' + runId + '?attemptId=a%2Fb&callId=c%261')
    fireEvent.click(screen.getByText('重试'))
    expect((await screen.findByText(html)).children.length).toBe(0)
    expect(screen.getByText('结果摘要')).toBeDefined()
    fireEvent.click(screen.getByText('收起完整结果'))
    expect(screen.queryByText(html)).toBeNull()
    fireEvent.click(screen.getByText('展开查看完整结果'))
    fireEvent.click(screen.getByText('收起完整结果'))
    expect(fetch.mock.calls[4][1].signal.aborted).toBe(true)
  })

  it('主任务结束仍刷新排队中的产物，收到终态后停止', async () => {
    setupEditor()
    vi.useFakeTimers()
    const submitted = { id: 's', attemptId: 'a', role: 'status', callId: 'c', taskId: '11', at: 120, eventType: 'TASK_SUBMITTED', content: '排队中' }
    const done = { ...submitted, id: 'd', at: 123, role: 'result', eventType: 'TASK_COMPLETED', content: JSON.stringify({ fileUrl: 'http://example.com/v.mp4' }) }
    const fetch = vi.fn().mockResolvedValueOnce(taskCanvas(true))
      .mockResolvedValueOnce(ok({ ...finished, events: [submitted] }))
      .mockResolvedValueOnce(ok({ ...finished, events: [submitted, done] }))
    vi.stubGlobal('fetch', fetch)
    await act(async () => { renderCanvas('?free=1&canvasId=' + item.canvasId) })
    await act(async () => { fireEvent.click(screen.getByText('会话历史')) })
    expect(screen.getByText('排队中')).toBeDefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(8500) })
    expect(screen.getByText('查看结果').getAttribute('href')).toBe('http://example.com/v.mp4')
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it.each([false, true])('管理员从监控打开他人画布，仅按会话返回的归属读取完整结果，执行详情 %s', async details => {
    setupEditor()
    const ownerId = '9123456789012345677'
    const event = { id: 'r', role: 'result', attemptId: 'a', callId: 'c', at: 10, content: '他人任务摘要', resultType: 'OBJECT_STORAGE' }
    const fetch = vi.fn()
      .mockResolvedValueOnce(ok({ ...item, editable: true, flow, task: { ...task, status: 'SUCCESS', stage: 'SUCCESS' } }))
      .mockResolvedValueOnce(ok({ ...finished, ownerId, canCancel: false, canRestart: false, events: [event] }))
      .mockResolvedValueOnce(ok({ content: '他人任务结果' }))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId + '&ownerId=123')
    fireEvent.click(await screen.findByText('查看参数'))
    await screen.findByText(task.entryKey)
    expect(screen.getByText(task.skillKey)).toBeDefined()
    expect(screen.getByText(task.runId)).toBeDefined()
    expect(fetch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('会话历史'))
    await screen.findByText('他人任务摘要')
    if (details) fireEvent.click(screen.getByText('执行详情'))
    // 服务端对他人任务仍返回 canCancel/canRestart=false，不能靠 readOnlyView 隐藏按钮。
    expect(screen.queryByText('重新发起')).toBeNull()
    expect(screen.queryByText('停止任务')).toBeNull()
    expect(screen.getByText('保存到云端')).toBeDefined()
    fireEvent.click(screen.getByText('展开查看完整结果'))
    await screen.findByText('他人任务结果')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, sessionPath + '/session',
      '/api/lens/background-agent/results/' + runId + '?attemptId=a&callId=c&ownerId=' + ownerId])
    expect(fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  })

  it('管理员查看未绑定技能的他人画布，保留会话入口，参数面板显示空技能', async () => {
    setupEditor()
    const unbound = { ...task, skillKey: '' }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(ok({ ...item, editable: true, flow,
      task: { ...unbound, status: 'SUCCESS', stage: 'SUCCESS' } })))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('查看参数'))
    await screen.findByText('—')
    expect(screen.getByText('会话历史')).toBeDefined()
    expect(screen.getByText(task.entryKey)).toBeDefined()
    expect(screen.getByText('保存到云端')).toBeDefined()
  })

  it('管理员按任务进入他人画布，运行中只读并轮询，完成后进入编辑器', async () => {
    vi.useFakeTimers()
    setupEditor()
    const preview = { ...item, editable: false, flow }
    const fetch = vi.fn().mockResolvedValueOnce(ok({ canvasId: item.canvasId }))
      .mockResolvedValueOnce(ok({ ...preview, task }))
      .mockResolvedValueOnce(ok({ ...item, editable: true, flow,
        task: { ...task, status: 'SUCCESS', stage: 'SUCCESS' } }))
    vi.stubGlobal('fetch', fetch)
    await act(async () => { renderCanvas('?free=1&runId=' + runId) })
    expect(screen.getByText(/成片任务执行中.*只读/)).toBeDefined()
    expect(screen.getByText('会话历史')).toBeDefined()
    expect(screen.getByText('查看参数')).toBeDefined()
    expect(fetch).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(11000) })
    expect(screen.getByText('成片任务已完成')).toBeDefined()
    expect(screen.getByText('保存到云端')).toBeDefined()
    expect(screen.queryByText(/成片任务执行中.*只读/)).toBeNull()
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([sessionPath, path, path])
  })

  it.each([true, false])('普通用户在关联任务的画布中看不到会话历史和查看参数，可编辑 %s', async editable => {
    vi.mocked(usePromptEditorAdmin).mockReturnValue(false)
    setupEditor()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(taskCanvas(editable)))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    if (editable) await screen.findByText('保存到云端')
    else fireEvent.click(await screen.findByText('我知道了'))
    expect(screen.queryByText('会话历史')).toBeNull()
    expect(screen.queryByText('查看参数')).toBeNull()
  })

  it('普通云端画布不显示会话与任务参数', async () => {
    setupEditor()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(success()))
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    await screen.findByText('保存到云端')
    expect(screen.queryByText('会话历史')).toBeNull()
    expect(screen.queryByText('查看参数')).toBeNull()
  })

  it('只读会话按轮次展示、折叠长文本，运行时轮询，结束后停止并保留抽屉', async () => {
    vi.useFakeTimers()
    setupEditor()
    const fetch = vi.fn().mockResolvedValueOnce(taskCanvas(false)).mockResolvedValueOnce(ok(history))
      .mockResolvedValueOnce(ok(finished)).mockResolvedValueOnce(taskCanvas(true))
    vi.stubGlobal('fetch', fetch)
    await act(async () => { renderCanvas('?free=1&canvasId=' + item.canvasId) })
    expect(fetch).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    fireEvent.click(screen.getByText('我知道了'))
    await act(async () => { fireEvent.click(screen.getByText('会话历史')) })
    expect(fetch).toHaveBeenCalledWith(sessionPath + '/session', expect.objectContaining({ method: 'GET' }))
    expect(screen.getAllByText(/第 .* 轮/)).toHaveLength(2)
    expect(screen.getByText('工具调用 · 读取画布')).toBeDefined()
    expect(screen.queryByText('展开全文')).toBeNull()
    fireEvent.click(screen.getByText('执行详情'))
    fireEvent.click(screen.getByText('展开全文'))
    expect(screen.getByText(history.events[1].content)).toBeDefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(screen.getByText('重新发起')).toBeDefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(8000) })
    expect(screen.getByText('保存到云端')).toBeDefined()
    expect(screen.getByText('收起')).toBeDefined()
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it.each([true, false])('确认后按版本操作并刷新会话和画布，初始可编辑 %s', async editable => {
    setupEditor()
    const action = editable ? 'restart' : 'cancel'
    const fetch = vi.fn().mockResolvedValueOnce(taskCanvas(editable))
      .mockResolvedValueOnce(ok({ ...(editable ? finished : history), events: [] }))
      .mockResolvedValueOnce(ok(null))
      .mockImplementation(async (url: string) => url === path ? taskCanvas(!editable) : ok(editable ? history : finished))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    if (!editable) fireEvent.click(await screen.findByText('我知道了'))
    fireEvent.click(await screen.findByText('会话历史'))
    await screen.findByText('该任务暂无会话记录。')
    fireEvent.click(screen.getByText(editable ? '重新发起' : '停止任务'))
    expect(fetch).toHaveBeenCalledTimes(2)
    fireEvent.click(await screen.findByText(editable ? '确认重新发起' : '确认停止'))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(5))
    expect(fetch).toHaveBeenNthCalledWith(3, sessionPath + '/' + action, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ revision: 7 }), headers: { 'Content-Type': 'application/json' },
    }))
    expect(await screen.findByText('工具调用 · 读取画布')).toBeDefined()
    expect(screen.queryByTestId('snapshot') !== null).toBe(editable)
  })

  it('重新发起时即时检查未保存编辑，拒绝提交并保留画布', async () => {
    setupEditor()
    const fetch = vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockImplementation(async () => ok(finished))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    fireEvent.click(await screen.findByText('重新发起'))
    draft.graph = { nodes: [], edges: [] }
    fireEvent.click(await screen.findByText('确认重新发起'))
    await screen.findByText(/请先将画布修改保存到云端/)
    expect(fetch.mock.calls.some(([, init]) => init.method === 'POST')).toBe(false)
    expect(draft.load).toHaveBeenCalledTimes(1)
    expect(leaving()).toBe(true)
  })

  it('任务提交后、画布刷新回包前新增的编辑也不覆盖', async () => {
    setupEditor()
    let finishRefresh!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finishRefresh = resolve })
    const fetch = vi.fn().mockResolvedValueOnce(taskCanvas(true)).mockResolvedValueOnce(ok(finished))
      .mockResolvedValueOnce(ok(null)).mockImplementation((url: string) => url === path ? pending : Promise.resolve(ok(history)))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('会话历史'))
    fireEvent.click(await screen.findByText('重新发起'))
    fireEvent.click(await screen.findByText('确认重新发起'))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(5))
    draft.graph = { nodes: [], edges: [] }
    await act(async () => { finishRefresh(taskCanvas(false)) })
    expect(screen.getByText(/已暂停刷新/)).toBeDefined()
    expect(screen.getByText('保存到云端')).toBeDefined()
    expect(draft.load).toHaveBeenCalledTimes(1)
    expect(leaving()).toBe(true)
  })

  it('停止冲突后刷新权限和记录，不自动重放请求', async () => {
    setupEditor()
    const fetch = vi.fn().mockResolvedValueOnce(taskCanvas(false)).mockResolvedValueOnce(ok(history))
      .mockResolvedValueOnce(response({ code: 409 })).mockResolvedValueOnce(ok(finished))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    fireEvent.click(await screen.findByText('我知道了'))
    fireEvent.click(await screen.findByText('会话历史'))
    fireEvent.click(await screen.findByText('停止任务'))
    fireEvent.click(await screen.findByText('确认停止'))
    await screen.findByText(/版本冲突/)
    await screen.findByText('重新发起')
    expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
  })

  it('关联后台任务时展示参数入口和右侧参数面板', async () => {
    const task = { runId, status: 'RUNNING', stage: 'DECIDING', entryKey: 'free-canvas-film', skillKey: 'custom-skill' }
    const fetch = vi.fn().mockResolvedValue(response({ code: 200, data: { ...item, editable: false, flow, task } }))
    vi.stubGlobal('fetch', fetch)
    renderCanvas('?free=1&canvasId=' + item.canvasId)
    const trigger = await screen.findByText('查看参数')
    fireEvent.click(trigger)
    expect(await screen.findByText('任务参数')).toBeDefined()
    expect(screen.getByText('free-canvas-film')).toBeDefined()
    expect(screen.getByText('custom-skill')).toBeDefined()
    expect(screen.getByText('正在规划')).toBeDefined()
    expect(screen.getByText('执行中')).toBeDefined()
  })
})
