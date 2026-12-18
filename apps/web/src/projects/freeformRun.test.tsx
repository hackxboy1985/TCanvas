import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, waitFor, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import FreeformCanvasApp from './FreeformCanvasApp'
import { getCanvas, createCanvas, deleteCanvas, resolveRunCanvas, type CanvasFlow } from './freeformRun'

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
vi.mock('./useFreeformSplit', () => ({ useFreeformSplit: () => ({}) }))
vi.mock('../canvas/Canvas', async () => ({ default: (await import('react')).forwardRef(() => null) }))
vi.mock('../ui/ParamModal', () => ({ default: () => null }))
vi.mock('../ui/PreviewModal', () => ({ default: () => null }))
vi.mock('../ui/toast', () => ({ ToastHost: () => null }))
vi.mock('../ui/uiStore', () => ({ useUIStore: { getState: () => ({ setRestoreViewport: vi.fn() }), subscribe: () => () => undefined } }))
vi.mock('@xyflow/react', () => ({
  ReactFlow: ({ nodes, nodesDraggable, nodesConnectable, elementsSelectable, deleteKeyCode, defaultViewport, children }: {
    nodes: { id: string }[]; nodesDraggable: boolean; nodesConnectable: boolean; elementsSelectable: boolean
    deleteKeyCode: null; defaultViewport: { zoom: number }; children: ReactNode
  }) => <div data-testid="snapshot" data-preview={JSON.stringify({ nodesDraggable, nodesConnectable, elementsSelectable, deleteKeyCode, defaultViewport })}>{nodes.map(node => node.id)}{children}</div>,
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
      defaultViewport: flow.viewport,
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
})
