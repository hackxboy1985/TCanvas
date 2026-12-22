import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MantineProvider } from '@mantine/core'
import { readLensModelIsDefault, toLensModelOptions } from '../../src/config/useModelOptions'
import type { LensModelOption } from '../../src/api/lens'
import type { ModelOption } from '../../src/config/models'

/**
 * 分镜视频节点「模型默认值」契约测试。
 *
 * <p>需求：分镜视频节点底部工具栏的模型列表默认选中「剧配置页配置的默认生视频模型」
 * （后端 /api/model/shot_video 的 markDefault() 打出的 isDefault），
 * 未配置默认模型时回退到列表第一个可用模型，且不允许出现模型为空。
 */

// 可切换的模型列表：由各用例在渲染前设置
const { modelState } = vi.hoisted(() => ({ modelState: { options: [] as ModelOption[] } }))
vi.mock('../../src/config/useModelOptions', async (original) => {
  const actual = await original<typeof import('../../src/config/useModelOptions')>()
  return { ...actual, useLensModelOptions: () => modelState.options }
})
// 分镜节点现在按选择器订阅 edges（useRFStore(selector)），mock 必须同时支持函数调用与 getState。
vi.mock('../../src/canvas/store', () => {
  const state = { nodes: [] as unknown[], edges: [] as unknown[], updateNodeData: vi.fn() }
  const useRFStore = (selector: (value: typeof state) => unknown) => selector(state)
  return { useRFStore: Object.assign(useRFStore, { getState: () => state }) }
})
import { setLanguage } from '../../src/canvas/i18n'
setLanguage('zh')
const editing = vi.hoisted(() => ({ editingNodeId: '' }))
vi.mock('../../src/canvas/CanvasRenderContext', () => ({ useCanvasRenderContext: () => ({ ...editing, }) }))
vi.mock('../../src/api/lens', () => ({ editStoryboard: vi.fn().mockResolvedValue({}), clearStoryboardSpeaker: vi.fn(), submitShotVideo: vi.fn() }))
vi.mock('@xyflow/react', () => ({
  Handle: () => null,
  Position: { Bottom: 'bottom', Top: 'top', Left: 'left', Right: 'right' },
  NodeToolbar: ({ children }: { children: React.ReactNode }) => <div className="test-shot-toolbar">{children}</div>,
  useReactFlow: () => ({ getNode: () => null, setCenter: vi.fn() }),
  // 分镜节点内嵌的 React Flow 组件会读内部 store；测试环境给一个空 store 即可。
  useStore: (selector: (state: Record<string, unknown>) => unknown) => selector({}),
}))
// 只替换下拉框传输层，方便断言当前选中值
vi.mock('@mantine/core', async (original) => ({
  ...await original<typeof import('@mantine/core')>(),
  Select: ({ data, value, onChange, placeholder, 'aria-label': label }: {
    data: { value: string; label: string; disabled?: boolean }[]
    value?: string | null
    onChange: (value: string) => void
    placeholder?: string
    'aria-label'?: string
  }) => (
    <select className="test-shot-select" aria-label={label || placeholder} value={value || ''} onChange={(e) => onChange(e.target.value)}>
      {data.map((option) => <option className="test-shot-option" key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
    </select>
  ),
}))

const rows: LensModelOption[] = [
  { value: 42, label: 'Seedance2.0', enabled: true },
  { value: 44, label: 'Seedance2.0-fast', enabled: true, isDefault: true },
  { value: 40, label: 'ViduQ2-多参', enabled: false },
]

afterEach(cleanup)

describe('lens 默认生视频模型', () => {
  it('后端 isDefault 透传为模型选项 meta.isDefault', () => {
    const options = toLensModelOptions(rows)
    expect(options.map((option) => readLensModelIsDefault(option.meta))).toEqual([false, true, false])
  })

  it('未配置默认模型时所有选项都不是默认，交由调用方回退到第一个', () => {
    const options = toLensModelOptions([{ value: 42, label: 'A', enabled: true }])
    expect(options.every((option) => readLensModelIsDefault(option.meta) === false)).toBe(true)
  })

  it('默认模型被禁用时不算可用默认，回退到第一个可用模型', () => {
    const options = toLensModelOptions([
      { value: 42, label: 'Seedance2.0', enabled: true },
      { value: 44, label: 'Seedance2.0-fast', enabled: false, isDefault: true },
    ])
    const configuredDefault = options.find((option) => readLensModelIsDefault(option.meta) && !option.disabled)
    expect(configuredDefault).toBeUndefined()
    expect(options[0]?.value).toBe('42')
  })

  it('readLensModelIsDefault 对非法 meta 返回 false', () => {
    expect(readLensModelIsDefault(undefined)).toBe(false)
    expect(readLensModelIsDefault(null)).toBe(false)
    expect(readLensModelIsDefault('isDefault')).toBe(false)
    expect(readLensModelIsDefault({ isDefault: 'true' })).toBe(false)
  })

  it('分镜节点渲染时默认选中剧配置的默认生视频模型（模型不为空）', async () => {
    modelState.options = toLensModelOptions(rows)
    const LensShotNode = (await import('../../src/canvas/nodes/LensShotNode')).default
    const props = { id: 'shot-default', data: {}, selected: true } as React.ComponentProps<typeof LensShotNode>
    editing.editingNodeId = props.id
    render(<MantineProvider><LensShotNode {...props} /></MantineProvider>)
    const select = screen.getByLabelText('选择生视频模型') as HTMLSelectElement
    expect(select.value).toBe('44')
  })

  it('未配置默认模型时分镜节点回退到列表第一个模型', async () => {
    modelState.options = toLensModelOptions([
      { value: 42, label: 'Seedance2.0', enabled: true },
      { value: 45, label: 'Seedance2.0-turbo', enabled: true },
    ])
    const LensShotNode = (await import('../../src/canvas/nodes/LensShotNode')).default
    const props = { id: 'shot-fallback', data: {}, selected: true } as React.ComponentProps<typeof LensShotNode>
    editing.editingNodeId = props.id
    render(<MantineProvider><LensShotNode {...props} /></MantineProvider>)
    const select = screen.getByLabelText('选择生视频模型') as HTMLSelectElement
    expect(select.value).toBe('42')
  })
})
