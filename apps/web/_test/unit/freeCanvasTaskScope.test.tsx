import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { MantineProvider } from '@mantine/core'
import { FreeCanvasTaskScope, freeCanvasTaskId } from '../../src/canvas/utils/freeCanvasTaskScope'
import { AssetTaskPanel } from '../../src/canvas/components/AssetTaskPanel'
import { TaskResultDrawer } from '../../src/canvas/components/TaskResultDrawer'
import { listCanvasFreeNodeTasks } from '../../src/api/lens'
import { $ } from '../../src/canvas/i18n'

vi.mock('../../src/canvas/utils/lensAssetTaskApplications', () => ({ loadLensAssetTaskApplications: async () => [] }))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('免剧云画布任务归属', () => {
  it('拒绝缺少节点或无效画布的查询，不退化为全部任务', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    expect(freeCanvasTaskId('9007199254740993')).toBe('9007199254740993')
    expect(freeCanvasTaskId(Number('9007199254740993'))).toBeNull()
    const scope = { dramaId: '', sceneId: 7, assetType: 10 }
    const message = $('画布节点缺少任务归属信息，无法查询任务')
    await expect(listCanvasFreeNodeTasks(scope)).rejects.toThrow(message)
    await expect(listCanvasFreeNodeTasks({ ...scope, assetId: Number('9007199254740993') })).rejects.toThrow(message)
    await expect(listCanvasFreeNodeTasks({ ...scope, assetId: '9223372036854775808' })).rejects.toThrow(message)
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['面板', '抽屉'])('%s 仅按已加载画布与节点查询，并把视频地址渲染为视频', async (mode) => {
    const requests: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (url === '/api/system/user/canViewParams') return new Response(JSON.stringify({ code: 200, data: false }))
      expect(url).toBe('/api/task/list')
      requests.push(JSON.parse(String(options.body)))
      return new Response(JSON.stringify({ code: 200, total: 1, rows: [{ id: '1', taskStatus: 'SUCCESS', moduleName: '视频模型', fileUrl: 'https://example.org/output.mp4?x=1' }] }))
    })
    render(<MantineProvider>{mode === '面板' ? <FreeCanvasTaskScope.Provider value={freeCanvasTaskId('1000000000019')}>
      <AssetTaskPanel nodeId="v" data={{ canvasNodeAssetId: 33 }} onClose={vi.fn()} />
    </FreeCanvasTaskScope.Provider> : <TaskResultDrawer opened onClose={vi.fn()} target={{
      nodeId: 'v', title: '视频', kind: 'canvas', dramaId: '', canvasFlowId: 1000000000019, canvasNodeAssetId: 33,
    }} />}</MantineProvider>)
    await waitFor(() => expect(document.querySelector('video')?.src).toBe('https://example.org/output.mp4?x=1'))
    expect(requests).toEqual([expect.objectContaining({ noDramaId: true, sceneId: '1000000000019', assetId: '33', assetType: 10 })])
    expect(requests[0]).not.toHaveProperty('dramaId')
  })
})
