import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('./freeformImageRunner', () => ({ runFreeformImage: vi.fn() }))
vi.mock('../ui/toast', () => ({ toast: vi.fn() }))
vi.mock('../canvas/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../canvas/i18n')>()
  return { ...actual, $: (text: string) => text }
})

import { runNodeRemote } from './remoteRunner'
import { runFreeformImage } from './freeformImageRunner'

beforeEach(() => {
  window.history.replaceState({}, '', '/canvas/?free=1')
})
afterEach(() => {
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})

/** 只伪造 runNodeRemote 自由画布分支所需的最小状态，绝不调用任何真实服务。 */
function fakeState(kind: string) {
  const setNodeStatus = vi.fn()
  const appendLog = vi.fn()
  return {
    setNodeStatus, appendLog,
    state: { nodes: [{ id: 'i', data: { kind } }], setNodeStatus, appendLog, isCanceled: () => false },
  }
}

it('自由画布 image 节点交给图片 runner，由它自己保存并提交', async () => {
  const { state, setNodeStatus } = fakeState('image')
  await runNodeRemote('i', () => state as never, () => {})
  expect(runFreeformImage).toHaveBeenCalledWith('i', expect.any(Function))
  expect(setNodeStatus).not.toHaveBeenCalled()
})

it('自由画布其它类型仍显式失败，不提示去项目画布执行', async () => {
  const { state, setNodeStatus, appendLog } = fakeState('text')
  await runNodeRemote('i', () => state as never, () => {})
  expect(runFreeformImage).not.toHaveBeenCalled()
  expect(setNodeStatus).toHaveBeenCalledWith('i', 'error',
    { progress: 0, lastError: '自由画布暂不支持该类型节点的手动生成' })
  expect(appendLog).toHaveBeenCalled()
  expect(String(setNodeStatus.mock.calls[0][2].lastError)).not.toContain('项目画布')
})
