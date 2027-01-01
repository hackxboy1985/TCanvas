import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

const { useImageResourceMock, useViewportVisibilityMock } = vi.hoisted(() => ({
  useImageResourceMock: vi.fn(),
  useViewportVisibilityMock: vi.fn(),
}))

vi.mock('../../src/domain/resource-runtime/hooks/useImageResource', () => ({
  useImageResource: useImageResourceMock,
}))
vi.mock('../../src/domain/resource-runtime/hooks/useViewportVisibility', () => ({
  useViewportVisibility: useViewportVisibilityMock,
}))

import { ManagedImage } from '../../src/domain/resource-runtime/components/ManagedImage'

const SOURCE = 'https://oss.example/a.jpg'

/** 构造 useImageResource 的返回快照（只覆盖本测试关心的字段）。 */
function snapshot(overrides: Record<string, unknown> = {}): never {
  return {
    id: 'r1', url: SOURCE, state: 'ready', renderUrl: 'blob:ready', transport: 'worker-object-url',
    lastError: null, estimatedBytes: null, width: 10, height: 10, failurePhase: null, ownerCount: 1,
    ...overrides,
  } as never
}

describe('ManagedImage worker 加载失败回退', () => {
  beforeEach(() => {
    useViewportVisibilityMock.mockReturnValue({ ref: { current: null }, isVisible: true, hasEverBeenVisible: true })
  })

  it('资源就绪时用解码出的 blob URL', () => {
    useImageResourceMock.mockReturnValue(snapshot())
    const { getByRole } = render(<ManagedImage className="mi" src={SOURCE} alt="参考图" />)
    expect(getByRole('img').getAttribute('src')).toBe('blob:ready')
  })

  it('worker fetch 失败后回退为原 URL 的普通 img，不再停在透明 gif', () => {
    useImageResourceMock.mockReturnValue(snapshot({ state: 'failed', renderUrl: null, failurePhase: 'fetch', lastError: 'Failed to fetch' }))
    const { getByRole } = render(<ManagedImage className="mi" src={SOURCE} alt="参考图" />)
    expect(getByRole('img').getAttribute('src')).toBe(SOURCE)
  })

  it('加载中仍显示透明占位，等资源就绪', () => {
    useImageResourceMock.mockReturnValue(snapshot({ state: 'loading', renderUrl: null }))
    const { getByRole } = render(<ManagedImage className="mi" src={SOURCE} alt="参考图" />)
    expect(getByRole('img').getAttribute('src')?.startsWith('data:image/gif')).toBe(true)
  })
})
