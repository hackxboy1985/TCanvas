import React from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MantineProvider } from '@mantine/core'
import { CANVAS_NODE_ASSET_TYPE, LensAssetTaskStatus } from '../../src/api/lens'
import { FreeCanvasTaskScope, freeCanvasTaskId } from '../../src/canvas/utils/freeCanvasTaskScope'
import { AssetTaskPanel } from '../../src/canvas/components/AssetTaskPanel'
import { TaskResultDrawer } from '../../src/canvas/components/TaskResultDrawer'
import { $ } from '../../src/canvas/i18n'

// 仅编号来自历史画布 112；媒体与回执为离线样本，不访问业务服务。
const sceneId = '1000000000112'
const historyIds = ['438620575563008692', '905280821510752147']
const video = 'https://example.invalid/result.mp4'
const failure = 'offline-failure-detail'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

/** 仅替换网络边界，保留节点身份读取、接口序列化与卡片渲染。 */
function mount(mode: string, assetId: string) {
  const queries: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url === '/api/system/user/canViewParams') return Response.json({ code: 200, data: false })
    expect(url).toBe('/api/task/list')
    const query = JSON.parse(String(options.body)) as Record<string, unknown>
    queries.push(query)
    const rows = [
      { id: '1', moduleName: 'A', taskStatus: LensAssetTaskStatus.Success, fileUrl: video },
      { id: '2', moduleName: 'A', taskStatus: LensAssetTaskStatus.Failed, resMsg: failure },
    ].filter(row => (!query.taskStatus || row.taskStatus === query.taskStatus) && row.taskStatus !== query.taskStatusNot)
    return Response.json({ code: 200, rows, total: rows.length })
  })
  const canvasId = freeCanvasTaskId(sceneId)
  const nodeId = 'shot-video'
  render(<MantineProvider>{mode === '面板' ? <FreeCanvasTaskScope.Provider value={canvasId}>
    <AssetTaskPanel nodeId={nodeId} data={{ kind: 'video', shotMeta: { order: 1 }, canvasNodeAssetId: assetId }} onClose={vi.fn()} />
  </FreeCanvasTaskScope.Provider> : <TaskResultDrawer opened onClose={vi.fn()} target={{
    kind: 'canvas', title: nodeId, nodeId, dramaId: '', canvasFlowId: canvasId ?? undefined, canvasNodeAssetId: assetId,
  }} />}</MantineProvider>)
  return queries
}

describe.each(['面板', '抽屉'])('自由分镜历史任务：%s', mode => {
  it.each(historyIds)('精确提交无剧查询，保留资产编号 %s', async assetId => {
    const queries = mount(mode, assetId)
    await waitFor(() => expect(queries).toHaveLength(1))
    expect(queries[0]).toMatchObject({ sceneId, assetId, noDramaId: true, assetType: CANVAS_NODE_ASSET_TYPE })
    expect(queries[0]).not.toHaveProperty('dramaId')
    await waitFor(() => expect(document.querySelector('video')?.src).toBe(video))
  })

  it('默认同时显示成功与失败，筛选时只展示目标状态', async () => {
    // jsdom 不提供 Mantine 键盘导航所需的元素滚动能力。
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    onTestFinished(() => {
      if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    })
    const queries = mount(mode, '33')
    await screen.findByText(failure)
    expect(document.querySelector('video')?.src).toBe(video)
    expect(queries[0]).not.toHaveProperty('taskStatusNot')
    const select = screen.getByRole('textbox', { name: $('资产任务状态') })
    expect(select).toHaveValue($('全部'))
    fireEvent.click(select)
    fireEvent.click(await screen.findByRole('option', { name: $('成功') }))
    await waitFor(() => expect(screen.queryByText(failure)).toBeNull())
    expect(queries.at(-1)?.taskStatus).toBe(LensAssetTaskStatus.Success)
    expect(document.querySelector('video')?.src).toBe(video)
    fireEvent.click(select)
    fireEvent.click(await screen.findByRole('option', { name: $('失败') }))
    await screen.findByText(failure)
    expect(queries.at(-1)?.taskStatus).toBe(LensAssetTaskStatus.Failed)
    expect(document.querySelector('video')).toBeNull()
  })
})
