import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import { collectOrderedUpstreamReferenceItems, collectUpstreamReferenceStripItems } from '../../src/canvas/nodes/taskNode/upstreamReferences'

/**
 * 上游参考图来源上限。
 *
 * <p>非 lens 链路的既有口径是「最多 3 个上游图片来源」；lens 画布的多参考图任务
 * （局部编辑、多图层）需要按图位收集更多来源，因此上限必须可配。
 * 这组用例锁定：默认值不变、放宽后能取到更多来源、顺序由 upstreamReferenceOrder 决定。
 */
function buildImageNode(index: number): Node {
  return {
    id: `image-${index}`,
    type: 'taskNode',
    position: { x: index * 100, y: 0 },
    data: {
      kind: 'image',
      label: `参考图${index}`,
      imageResults: [{ url: `https://example.com/ref-${index}.png` }],
    },
  } as unknown as Node
}

function buildEdge(index: number): Edge {
  return {
    id: `edge-${index}`,
    source: `image-${index}`,
    target: 'target-1',
  } as unknown as Edge
}

describe('upstream reference source limits', () => {
  it('视频弹窗按入边展示全部资产且去重，生成引用不含空图和仅供预览的相对路径', () => {
    const nodes = [1, 2, 3, 4, 5, 6].map(buildImageNode)
    nodes[0].data = { kind: 'image', assetCategory: 1, label: '小明', imageUrl: '/role.png' }
    nodes[1].data = { kind: 'image', assetCategory: 2, label: '街道', imageUrl: '  ' }
    nodes[2].data = { kind: 'image', assetCategory: 3, label: '背包' }
    const target = { id: 'target-1', position: { x: 0, y: 0 }, data: {
      kind: 'video', upstreamReferenceOrder: ['image-1', 'image-2', 'image-3'],
    } }
    nodes.push(target)
    const edges = [1, 2, 3, 4, 5].map(buildEdge)
    edges.push({ ...buildEdge(3), id: '重复边' }, { ...buildEdge(6), target: '其他视频' })
    const items = collectUpstreamReferenceStripItems(nodes, edges, target.id)
    expect(items.map(item => item.label)).toEqual(['小明', '街道', '背包', '参考图5', '参考图4'])
    expect(items.slice(0, 3).map(item => item.previewUrl)).toEqual(['/role.png', '', ''])
    const generated = collectOrderedUpstreamReferenceItems(nodes, edges, target.id, 9)
    expect(generated.map(item => item.sourceNodeId)).toEqual(['image-5', 'image-4'])
    target.data.kind = 'image'
    expect(collectUpstreamReferenceStripItems(nodes, edges, target.id))
      .toEqual(collectOrderedUpstreamReferenceItems(nodes, edges, target.id))
  })

  it('默认最多收集 3 个上游图片来源（非 lens 口径不变）', () => {
    const nodes = [1, 2, 3, 4, 5].map(buildImageNode)
    nodes.push({
      id: 'target-1',
      type: 'taskNode',
      position: { x: 0, y: 0 },
      data: { kind: 'imageEdit', label: '图片编辑' },
    } as unknown as Node)
    const edges = [1, 2, 3, 4, 5].map(buildEdge)

    const items = collectOrderedUpstreamReferenceItems(nodes, edges, 'target-1')
    expect(items).toHaveLength(3)
  })

  it('lens 画布放宽上限后按 upstreamReferenceOrder 顺序返回全部来源', () => {
    const nodes = [1, 2, 3, 4, 5].map(buildImageNode)
    nodes.push({
      id: 'target-1',
      type: 'taskNode',
      position: { x: 0, y: 0 },
      data: {
        kind: 'imageEdit',
        label: '图片编辑',
        upstreamReferenceOrder: ['image-1', 'image-2', 'image-3', 'image-4', 'image-5'],
      },
    } as unknown as Node)
    const edges = [1, 2, 3, 4, 5].map(buildEdge)

    const items = collectOrderedUpstreamReferenceItems(nodes, edges, 'target-1', 9)
    expect(items).toHaveLength(5)
    expect(items.map((item) => item.previewUrl)).toEqual([
      'https://example.com/ref-1.png',
      'https://example.com/ref-2.png',
      'https://example.com/ref-3.png',
      'https://example.com/ref-4.png',
      'https://example.com/ref-5.png',
    ])
  })
})
