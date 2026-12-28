import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { getLensCurrentUserIsAdmin } from '../../src/api/lens'
import { usePromptEditorAdmin } from '../../src/auth/usePromptEditorAdmin'

const originalUrl = window.location.href

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', originalUrl)
})

it('自由画布无 dramaId 时从 Lens 身份响应顶层角色识别管理员', async () => {
  window.history.replaceState({}, '', '/canvas/?free=1&canvasId=7')
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
    code: 200, user: { userId: 1 }, roles: ['admin'], permissions: ['*:*:*'],
  })))
  vi.stubGlobal('fetch', fetch)
  const { result } = renderHook(() => usePromptEditorAdmin())
  expect(result.current).toBe(false)
  await waitFor(() => expect(result.current).toBe(true))
  expect(fetch).toHaveBeenCalledWith('/api/getInfo', expect.any(Object))
})

it('普通角色即使有查看参数权限也不是管理员', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
    code: 200, roles: ['common'], allowViewParams: '1',
  }))))
  await expect(getLensCurrentUserIsAdmin()).resolves.toBe(false)
})
