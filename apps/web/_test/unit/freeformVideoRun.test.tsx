import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useFreeformVideoRun } from '../../src/canvas/nodes/taskNode/useFreeformVideoRun'

const state = vi.hoisted(() => ({ updateNodeData: vi.fn(), run: vi.fn() }))
vi.mock('../../src/canvas/store', () => ({ useRFStore: { getState: () => state } }))
vi.mock('../../src/runner/freeformVideoRunner', () => ({ runFreeformVideo: state.run }))

it('视频工具栏设置实际参数并委托统一执行器；忙碌状态不可重复提交', async () => {
  const params = { videoAppId: '94', duration: 10, ratio: '16:9', resolution: '480p' }
  const hook = renderHook((status: string) => useFreeformVideoRun('video', true, { status }), { initialProps: 'idle' })
  await act(() => hook.result.current.run('镜头', params))
  expect(state.updateNodeData).toHaveBeenCalledWith('video', { prompt: '镜头', ...params })
  expect(state.run).toHaveBeenCalledWith('video', expect.any(Function))
  hook.rerender('running')
  await act(() => hook.result.current.run('镜头', params))
  expect(state.run).toHaveBeenCalledTimes(1)
})
