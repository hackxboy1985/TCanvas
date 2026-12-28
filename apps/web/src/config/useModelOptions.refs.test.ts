import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'

afterEach(() => {
  window.history.replaceState({}, '', '/')
  vi.doUnmock('../api/lens')
  vi.resetModules()
})

it('自由画布图片节点有参考图时只用图生图与全能生图列表，不混入纯文生图模型', async () => {
  window.history.replaceState({}, '', '/canvas/?free=1')
  const getImageModels = vi.fn(async () => [{ value: '11', label: '文生图模型' }])
  const getImage2ImageModels = vi.fn(async () => [{ value: '22', label: '图生图模型' }])
  vi.doMock('../api/lens', () => ({ getImageModels, getImage2ImageModels, getShotVideoModels: vi.fn(async () => []) }))
  const { preloadModelOptions } = await import('./useModelOptions')
  const options = await preloadModelOptions('image', true)
  expect(options.map(option => option.value)).toEqual(['22'])
  expect(getImageModels).not.toHaveBeenCalled()
  expect(getImage2ImageModels).toHaveBeenCalledTimes(1)
})

it('没有参考图时仍只取 /api/model/image', async () => {
  window.history.replaceState({}, '', '/canvas/?free=1')
  const getImageModels = vi.fn(async () => [{ value: '11', label: '文生图模型' }])
  const getImage2ImageModels = vi.fn(async () => [{ value: '22', label: '图生图模型' }])
  vi.doMock('../api/lens', () => ({ getImageModels, getImage2ImageModels, getShotVideoModels: vi.fn(async () => []) }))
  const { preloadModelOptions } = await import('./useModelOptions')
  const options = await preloadModelOptions('image', false)
  expect(options.map(option => option.value)).toEqual(['11'])
  expect(getImage2ImageModels).not.toHaveBeenCalled()
})

it('TaskNode 只在自由画布图片节点有上游引用时传入合并选项标志', () => {
  const source = readFileSync('src/canvas/nodes/TaskNode.tsx', 'utf8')
  expect(source).toContain('const modelList = useModelOptions(kind as NodeKind, freeformImageWithReferences)')
  expect(source).toContain("if (kind !== 'image' || !isFreeformCanvasMode()) return false")
})
