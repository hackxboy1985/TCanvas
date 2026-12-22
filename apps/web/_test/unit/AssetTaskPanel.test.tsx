import React from 'react'
import { getCurrentLanguage, setLanguage } from '../../src/canvas/i18n'
import { afterAll } from 'vitest'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { MantineProvider } from '@mantine/core'
// 任务状态文案在模块初始化时翻译，须先设定本套断言使用的语言。
const language = getCurrentLanguage()
setLanguage('zh')
const { AssetTaskPanel } = await import('../../src/canvas/components/AssetTaskPanel')
import { AssetTaskListButton } from '../../src/canvas/nodes/taskNode/components/AssetTaskListButton'
import { CanvasRenderContext } from '../../src/canvas/CanvasRenderContext'
import { LensAssetTaskStatus, type LensTaskPage } from '../../src/api/lens'

const mocks = vi.hoisted(() => ({ list: vi.fn(), apps: vi.fn(), permission: vi.fn() }))
vi.mock('../../src/api/lens', async (original) => ({ ...await original<typeof import('../../src/api/lens')>(), listAssetImageTasks: mocks.list, canViewTaskParams: mocks.permission }))
vi.mock('../../src/canvas/utils/lensAssetTaskApplications', async (original) => ({ ...await original<typeof import('../../src/canvas/utils/lensAssetTaskApplications')>(), loadLensAssetTaskApplications: mocks.apps }))
const data = { assetCategory: 1, entityId: '3914', parentEntityId: '3913' }
const wrap = (child: React.ReactNode) => <MantineProvider>{child}</MantineProvider>
beforeEach(() => {
  window.history.replaceState(null, '', '/canvas/?dramaId=720')
  mocks.apps.mockResolvedValue([{ value: '47', label: '应用显示名', enabled: true }])
  mocks.permission.mockResolvedValue(false)
  mocks.list.mockResolvedValue({ rows: [{ id: '1', taskStatus: 'SUCCESS', prompt: '当前资产任务', createUserName: '测试用户' }], total: 1 })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks() })
describe('工具栏右侧资产任务列表', () => {

  afterAll(() => setLanguage(language))

  it('从视频渠道请求读取真实参考图，排除文本项', async () => {
    const content = [{ type: 'image_url', image_url: { url: 'https://example.org/ref.jpg' } }, { type: 'text', text: '镜头' }]
    mocks.list.mockResolvedValue({ rows: [{ id: '1', taskStatus: 'SUCCESS', reqPar: JSON.stringify({ content }) }], total: 1 })
    render(wrap(<AssetTaskPanel data={data} onClose={vi.fn()} />))
    const ref = await screen.findByRole('img', { name: '参考图 1' })
    expect(ref.getAttribute('src')).toContain('ref.jpg')
  })
  it('头部按刷新、数量、扩展排序，扩展调用页面抽屉入口', async () => {
    const expand = vi.fn(), close = vi.fn()
    render(wrap(<AssetTaskPanel data={data} onClose={close} onExpand={expand} />))
    await screen.findByText('当前资产任务')
    const header = document.querySelector('.lens-asset-task-panel__header')
    const controls = Array.from(header?.children || []).map((element) => element.className)
    expect(controls.slice(-3)).toEqual([
      expect.stringContaining('lens-asset-task-panel__refresh'),
      expect.stringContaining('lens-asset-task-panel__count'),
      expect.stringContaining('lens-asset-task-panel__expand'),
    ])
    fireEvent.click(screen.getByRole('button', { name: '扩展任务列表' }))
    expect(expand).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '刷新任务列表' }))
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2))
  })

  it('未提供页面抽屉能力时不显示无效扩展入口', async () => {
    render(wrap(<AssetTaskPanel data={data} onClose={vi.fn()} />))
    await screen.findByText('当前资产任务')
    expect(screen.queryByRole('button', { name: '扩展任务列表' })).toBeNull()
  })

  it('身份信息与生成参数分别放在两行', async () => {
    mocks.list.mockResolvedValue({ rows: [{ id: '88', originAppId: 47, taskStatus: 'SUCCESS', createUserName: '提交用户', channel: '渠道甲', createTime: '2026-10-19 16:00:00', reqPar: JSON.stringify([{ ratio: '16:9', resolution: '2K', quality: 'high' }]) }], total: 1 })
    render(wrap(<AssetTaskPanel data={data} onClose={vi.fn()} />))
    await screen.findByText('应用显示名')
    const meta = document.querySelector('.lens-asset-task-panel__meta')
    expect(meta?.textContent).toBe('应用显示名成功提交用户渠道甲')
    const details = document.querySelector('.lens-asset-task-panel__details')
    expect(details?.textContent).toBe('2026-10-19 16:00:00 · #88 · 16:9 · 分辨率 2K · 质量 high')
    expect(details?.getAttribute('title')).toBe(details?.textContent)
  })
  it('按originAppId展示应用名，避免显示内部模型标识', async () => {
    mocks.list.mockResolvedValue({ rows: [{ id: '1', originAppId: 47, moduleName: '内部应用标识', model: 'internal-model', taskStatus: 'SUCCESS' }], total: 1 })
    render(wrap(<AssetTaskPanel data={data} onClose={vi.fn()} />))
    await screen.findByText('应用显示名')
    expect(screen.queryByText('内部应用标识')).toBeNull()
    expect(screen.queryByText('internal-model')).toBeNull()
  })
  it('本地入口不触发原右侧抽屉', () => {
    const drawer = vi.fn(), local = vi.fn()
    render(wrap(<CanvasRenderContext.Provider value={{ heavySelectionActive: false, heavySelectionDragging: false, selectedNodeCount: 1, onOpenTaskResult: drawer }}>
      <AssetTaskListButton nodeId="child" data={data} showLabel onOpen={local} />
    </CanvasRenderContext.Provider>))
    fireEvent.click(screen.getByRole('button', { name: '任务结果' }))
    expect(local).toHaveBeenCalledWith('child')
    expect(drawer).not.toHaveBeenCalled()
  })
  it('查询子资产自身ID且不创建抽屉遮罩，左上角关闭只调用关闭回调', async () => {
    const close = vi.fn()
    render(wrap(<AssetTaskPanel data={data} onClose={close} />))
    await screen.findByText('当前资产任务')
    expect(mocks.list).toHaveBeenCalledWith({ dramaId: '720', assetId: '3914', assetType: 0, applicationIds: ['47'], taskStatus: LensAssetTaskStatus.All, pageNum: 1, pageSize: 20 })
    expect(document.querySelector('.mantine-Drawer-root')).toBeNull()
    expect(screen.queryByRole('button', { name: '查看参数' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '关闭任务列表' }))
    expect(close).toHaveBeenCalledTimes(1)
  })
  it('错误可见且可手动重试', async () => {
    mocks.list.mockRejectedValueOnce(new Error('接口拒绝访问'))
    render(wrap(<AssetTaskPanel data={data} onClose={vi.fn()} />))
    await screen.findByText('接口拒绝访问')
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
    await screen.findByText('当前资产任务')
  })
  it('切换资产时废弃上一个资产的慢响应', async () => {
    let resolveOld: ((page: LensTaskPage) => void) | undefined
    mocks.list.mockImplementationOnce(() => new Promise<LensTaskPage>((resolve) => { resolveOld = resolve }))
    const view = render(wrap(<AssetTaskPanel data={data} onClose={vi.fn()} />))
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1))
    view.rerender(wrap(<AssetTaskPanel data={{ assetCategory: 2, entityId: '502' }} onClose={vi.fn()} />))
    await screen.findByText('当前资产任务')
    resolveOld?.({ rows: [{ id: 'old', prompt: '旧资产任务' }], total: 1 })
    await waitFor(() => expect(screen.queryByText('旧资产任务')).toBeNull())
    expect(mocks.list.mock.calls.at(-1)?.[0]).toMatchObject({ assetId: '502', assetType: 1 })
  })
  it('卸载后不再轮询未完成任务', async () => {
    mocks.list.mockResolvedValue({ rows: [{ id: '3', taskStatus: 'RUNNING', prompt: '等待生成的任务' }], total: 1 })
    const view = render(wrap(<AssetTaskPanel data={data} onClose={vi.fn()} />))
    await screen.findByText('等待生成的任务')
    vi.useFakeTimers()
    view.unmount()
    await vi.advanceTimersByTimeAsync(6000)
    expect(mocks.list).toHaveBeenCalledTimes(1)
  })
  it('显示多图结果和后端授权的参数入口', async () => {
    mocks.permission.mockResolvedValue(true)
    mocks.list.mockResolvedValue({ rows: [{ id: '2', taskStatus: 'SUCCESS', fileUrl: 'https://example.test/a.png,https://example.test/b.png', reqPar: '[{"aspectRatio":"16:9","images":["https://example.test/ref.png"]}]' }], total: 1 })
    render(wrap(<AssetTaskPanel data={data} onClose={vi.fn()} />))
    await screen.findByRole('button', { name: '预览结果 2' })
    expect(screen.getByRole('img', { name: '参考图 1' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '查看参数' })).toBeTruthy()
  })
})
