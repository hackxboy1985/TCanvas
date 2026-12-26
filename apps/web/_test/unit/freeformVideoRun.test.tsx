import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getCurrentLanguage, setLanguage } from '../../src/canvas/i18n'
import { ShotOrderHeader, freeVideoShotOrder, shotPreviewLabel } from '../../src/canvas/nodes/taskNode/components/ShotOrderHeader'
import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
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

const initialLanguage = getCurrentLanguage()
afterEach(() => setLanguage(initialLanguage))

it('仅使用真实正整数，不从缺失值、字符串或非法序号推算', () => {
  expect(freeVideoShotOrder(2)).toBe(2)
  for (const value of [undefined, null, 0, -1, 1.5, NaN, Infinity, '2', true]) {
    expect(freeVideoShotOrder(value)).toBeUndefined()
  }
})

it('未选中也显示原编号，反向缩放限幅且不会被生成遮罩模糊', () => {
  setLanguage('zh')
  const html = renderToStaticMarkup(<ShotOrderHeader order={2} selected={false} isDark zoom={0.25} aboveOverlay />)
  expect(html).toContain('分镜2')
  expect(html).toContain('scale(1.6)')
  expect(html).toContain('z-index:41')
})

it('剧画布保留选中样式、时长与状态，使用画布语言', () => {
  setLanguage('en')
  const html = renderToStaticMarkup(
    <ShotOrderHeader order={3} selected isDark={false} zoom={1} duration="5s">
      <span className="test-status" />
    </ShotOrderHeader>
  )
  expect(html).toContain('Storyboard3')
  expect(html).toContain('border-radius:999px')
  expect(html).toContain('5s')
  expect(html).toContain('test-status')
  expect(html).not.toContain('z-index:41')
})

it('快照不重复显示同号标题，保留自定义名称与其他编号', () => {
  setLanguage('zh')
  expect(shotPreviewLabel('分镜2', 2)).toBe('')
  expect(shotPreviewLabel('分镜#2', 2)).toBe('')
  expect(shotPreviewLabel('分镜21', 2)).toBe('分镜21')
  expect(shotPreviewLabel('自定义名称', 2)).toBe('自定义名称')
})
