import React from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { getCurrentLanguage, setLanguage } from '../../src/canvas/i18n'
import { render, screen } from '@testing-library/react'
import { MantineProvider } from '@mantine/core'

const { openPreviewMock } = vi.hoisted(() => ({ openPreviewMock: vi.fn() }))

// 参考区的引导图只做只读预览：图片组件与预览 store 都用轻量替身，断言交互契约
vi.mock('../../src/domain/resource-runtime', () => ({
  ManagedImage: (props: { src?: string; alt?: string; className?: string }) => (
    <img className={props.className} src={props.src} alt={props.alt} />
  ),
}))
vi.mock('../../src/ui/uiStore', () => ({
  useUIStore: { getState: () => ({ openPreview: openPreviewMock }) },
}))

import { UpstreamReferenceStrip } from '../../src/canvas/nodes/taskNode/components/UpstreamReferenceStrip'

const MASK_URL = 'https://oss.example/mask-focus-guide.png'

function renderStrip(maskGuideUrl?: string | null, items: React.ComponentProps<typeof UpstreamReferenceStrip>['items'] = []) {
  return render(
    <MantineProvider>
      <UpstreamReferenceStrip
        targetNodeId="image-edit-1"
        items={items}
        onRemove={() => undefined}
        onReorder={() => undefined}
        onToggleCanvasReferencePicker={() => undefined}
        canvasReferencePickerActive={false}
        maskGuideUrl={maskGuideUrl}
      />
    </MantineProvider>,
  )
}

/**
 * 锁定「节点本地局部编辑引导图」在上游参考区的只读展示：
 * 它是节点数据（poseMaskUrl），不是连线引用 —— 可预览、不可拖拽/删除、不参与顺序。
 */
describe('upstream reference strip · local mask guide', () => {
  const language = getCurrentLanguage()
  beforeAll(() => setLanguage('zh'))
  afterAll(() => setLanguage(language))
  afterEach(() => {
    openPreviewMock.mockReset()
  })

  it('无图资产只显示无图并保留悬停名称，有图资产显示缩略图并可预览', () => {
    renderStrip(null, [
      { edgeId: 'e1', sourceNodeId: 'n1', sourceKind: 'image', label: '背包', previewUrl: '', isStagingReference: false },
      { edgeId: 'e2', sourceNodeId: 'n2', sourceKind: 'image', label: '街道', previewUrl: '/scene.png', isStagingReference: false },
    ])
    screen.getByText('无图').click()
    expect(screen.getByTitle('背包').textContent).toBe('无图')
    expect(openPreviewMock).not.toHaveBeenCalled()
    expect(screen.getAllByRole('img')).toHaveLength(1)
    screen.getByAltText('街道').click()
    expect(openPreviewMock).toHaveBeenCalledWith({ url: '/scene.png', kind: 'image', name: '街道' })
  })

  it('有 poseMaskUrl 时展示只读引导图缩略图', () => {
    renderStrip(MASK_URL)
    expect(screen.getByLabelText('预览局部编辑引导图')).toBeTruthy()
    expect(screen.getByAltText('局部编辑引导图')).toBeTruthy()
  })

  it('没有 poseMaskUrl 时不渲染引导图', () => {
    renderStrip(null)
    expect(screen.queryByLabelText('预览局部编辑引导图')).toBeNull()
  })

  it('点击引导图走站内大图预览，且不进入参考图删除/排序交互', () => {
    renderStrip(MASK_URL)
    screen.getByLabelText('预览局部编辑引导图').click()
    expect(openPreviewMock).toHaveBeenCalledWith({
      url: MASK_URL,
      kind: 'image',
      name: '局部编辑引导图',
    })
    // 引导图卡片没有删除按钮（现有 items 为空，唯一按钮是「从画布选择参考」）
    expect(screen.queryByLabelText(/删除/)).toBeNull()
  })
})
