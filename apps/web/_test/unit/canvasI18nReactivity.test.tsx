/**
 * 画布语言运行时切换的回归测试。
 *
 * <p>背景：画布 i18n 原来是「加载时确定、非响应式」，切语言只让外层重渲染；
 * 节点组件被 React.memo 缓存（且投影时把 $() 结果烘焙进 node.data.label），
 * 导致节点内文案要刷新页面才更新。本测试锁定三件事：</p>
 * <ol>
 *   <li>setLanguage 会通知订阅者，$ 立即返回新语文案，退订后不再通知；</li>
 *   <li>被 React.memo 包裹、内部调用 useCanvasLanguage 的组件，切语言后文案立即更新；</li>
 *   <li>resolveNodeLabel 对 labelI18nKey 做插值，缺词条/业务名/用户改名时正确回退。</li>
 * </ol>
 */
import React from 'react'
import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { $, setLanguage, subscribeLanguage } from '../../src/canvas/i18n'
import { useCanvasLanguage } from '../../src/canvas/i18n/useCanvasLanguage'
import { resolveNodeLabel, resolveNodeTypeLabel } from '../../src/canvas/i18n/nodeLabel'

/**
 * 探针组件：被 React.memo 包裹（复现节点组件的缓存场景），
 * 内部只通过 useCanvasLanguage 订阅语言，文案用 $() 渲染。
 */
const MemoProbe = React.memo(function MemoProbe(): JSX.Element {
  useCanvasLanguage()
  return <span data-testid="probe">{$('分镜')}</span>
})

describe('画布语言运行时订阅', () => {
  afterEach(() => {
    // 恢复中文并清理存储，避免污染其它用例（i18n 是模块级单例状态）
    setLanguage('zh')
    localStorage.removeItem('tapcanvas-language')
  })

  it('setLanguage 通知订阅者、$ 立即切换，退订后不再通知', () => {
    setLanguage('zh')
    const listener = vi.fn()
    const unsubscribe = subscribeLanguage(listener)

    setLanguage('en')
    expect(listener).toHaveBeenCalledTimes(1)
    expect($('分镜')).toBe('Storyboard')

    // 重复设置同一语言不算变化，不应重复通知
    setLanguage('en')
    expect(listener).toHaveBeenCalledTimes(1)

    setLanguage('zh')
    expect(listener).toHaveBeenCalledTimes(2)
    expect($('分镜')).toBe('分镜')

    unsubscribe()
    setLanguage('en')
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('被 memo 包裹且内部使用 useCanvasLanguage 的组件，切语言后立即更新', () => {
    setLanguage('zh')
    render(<MemoProbe />)
    expect(screen.getByTestId('probe').textContent).toBe('分镜')

    act(() => {
      setLanguage('en')
    })
    expect(screen.getByTestId('probe').textContent).toBe('Storyboard')

    act(() => {
      setLanguage('zh')
    })
    expect(screen.getByTestId('probe').textContent).toBe('分镜')
  })
})

describe('resolveNodeLabel', () => {
  afterEach(() => {
    setLanguage('zh')
    localStorage.removeItem('tapcanvas-language')
  })

  it('按 labelI18nKey + labelI18nParams 插值，中英文都正确', () => {
    const shotLabel = { label: '分镜1', labelI18nKey: '分镜{{order}}', labelI18nParams: { order: 1 } }
    setLanguage('zh')
    expect(resolveNodeLabel(shotLabel)).toBe('分镜1')
    setLanguage('en')
    expect(resolveNodeLabel(shotLabel)).toBe('Storyboard 1')
  })

  it('英文词条缺失时回退 data.label，业务名称始终不翻译', () => {
    setLanguage('en')
    const unknownUiLabel = { label: '未知UI文案', labelI18nKey: '未知UI文案' }
    expect(resolveNodeLabel(unknownUiLabel)).toBe('未知UI文案')
    // 业务数据（角色名/场景名）没有 labelI18nKey，任何语言都原样展示
    expect(resolveNodeLabel({ label: '米玛' })).toBe('米玛')
    expect(resolveNodeLabel({ label: '医院手术室' })).toBe('医院手术室')
  })

  it('用户手动改名后（label 已不是中文原文）不再按 key 翻译', () => {
    setLanguage('en')
    const renamed = { label: '本场分镜', labelI18nKey: '分镜{{order}}', labelI18nParams: { order: 2 } }
    expect(resolveNodeLabel(renamed)).toBe('本场分镜')
  })

  it('无 key 且有兜底文案时返回兜底文案', () => {
    setLanguage('en')
    expect(resolveNodeLabel({}, 'Task')).toBe('Task')
    expect(resolveNodeLabel({ label: '' }, 'Task')).toBe('Task')
  })
})

describe('resolveNodeTypeLabel', () => {
  afterEach(() => {
    setLanguage('zh')
    localStorage.removeItem('tapcanvas-language')
  })

  it('lensTypeLabel 存中文原文，渲染期按当前语言翻译', () => {
    setLanguage('en')
    expect(resolveNodeTypeLabel({ lensTypeLabel: '剧本' }, '原始剧本')).toBe('Screenplay')
    setLanguage('zh')
    expect(resolveNodeTypeLabel({ lensTypeLabel: '台本' }, '原始剧本')).toBe('台本')
  })

  it('lensTypeLabel 缺失时返回兜底文案', () => {
    setLanguage('en')
    expect(resolveNodeTypeLabel({}, '子造型')).toBe('子造型')
  })
})
