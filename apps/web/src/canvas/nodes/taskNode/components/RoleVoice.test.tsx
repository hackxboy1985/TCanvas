import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import type { Edge } from '@xyflow/react'
import { roleName, rolePatch, speakerList } from '../roleVoice'
import { RoleVoiceBadge, RoleVoiceEditor } from './RoleVoice'

const graph = vi.hoisted(() => ({
  nodes: [
    { id: 'a', data: { kind: 'audio', label: '清亮', audioUrl: '/a.mp3' } },
    { id: 'r', data: { kind: 'image', label: '角色：小雨' } },
    { id: 's', data: { kind: 'image', assetKind: 'ROLE', assetName: '小雪' } },
  ],
  edges: [] as Edge[],
  updateNodeData: vi.fn(), deleteEdge: vi.fn(),
  onConnect: vi.fn((edge: Omit<Edge, 'id'>): void => { graph.edges.push({ ...edge, id: 'new' }) }),
}))
vi.mock('../../../store', () => ({ useRFStore: Object.assign((select: (state: typeof graph) => unknown) => select(graph), { getState: () => graph }) }))
vi.mock('@xyflow/react', () => ({ useNodeConnections: () => graph.edges, useNodesData: () => [graph.nodes[0]] }))

beforeEach(() => { graph.edges = []; vi.clearAllMocks() })

describe('角色和逐镜音色', () => {
  it('区分未指定和无台词，拒绝含分隔符的角色名', () => {
    expect(speakerList(undefined)).toBeUndefined()
    expect(speakerList('')).toEqual([])
    expect(speakerList('甲, 乙，甲')).toEqual(['甲', '乙'])
    expect(rolePatch('甲,乙')).toBeNull()
    expect(roleName({ kind: 'image', label: '角色：小雨', assetKind: 'PROP' })).toBe('')
  })
  it('手动设角色并同步名称', () => {
    const ui = render(<RoleVoiceEditor id="r" data={{ kind: 'image' }} readOnly={false} />)
    fireEvent.change(ui.getByLabelText('角色名'), { target: { value: ' 小雨 ' } })
    fireEvent.click(ui.getByText('设为角色'))
    expect(graph.updateNodeData).toHaveBeenCalledWith('r', expect.objectContaining({ assetKind: 'ROLE', assetName: '小雨', label: '角色：小雨' }))
  })
  it('兼容旧角色，选择无音频库编号的音频节点并连线', () => {
    const ui = render(<RoleVoiceEditor id="r" data={graph.nodes[1].data} readOnly={false} />)
    fireEvent.change(ui.getByLabelText('绑定音色'), { target: { value: 'a' } })
    expect(graph.onConnect).toHaveBeenCalledWith({ source: 'a', target: 'r', sourceHandle: 'out-audio', targetHandle: 'in-image' })
  })
  it('试听仅在点击时播放', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const ui = render(<RoleVoiceBadge id="r" />)
    expect(play).not.toHaveBeenCalled()
    fireEvent.click(ui.getByText('试听 · 清亮'))
    expect(play).toHaveBeenCalledOnce()
    play.mockRestore()
  })
  it('逐镜添加说话者，自动连角色，保留已有顺序，空串清除', () => {
    graph.edges = [{ id: '1', source: 'a', target: 'r' }, { id: '2', source: 'r', target: 'v' }]
    const ui = render(<RoleVoiceEditor id="v" data={{ kind: 'video', speakerName: '小雨' }} readOnly={false} />)
    expect(ui.queryByRole('alert')).toBeNull()
    fireEvent.change(ui.getByLabelText('添加说话者'), { target: { value: 's' } })
    expect(graph.onConnect).toHaveBeenCalledWith({ source: 's', target: 'v', sourceHandle: 'out-image', targetHandle: 'in-any' })
    expect(graph.updateNodeData).toHaveBeenCalledWith('v', { speakerName: '小雨,小雪' })
    fireEvent.click(ui.getByText('无台词'))
    expect(graph.updateNodeData).toHaveBeenLastCalledWith('v', { speakerName: '' })
  })
  it('音频直连视频不算绑定，失联角色也须提示', () => {
    graph.edges = [{ id: '1', source: 'a', target: 'v' }, { id: '2', source: 'r', target: 'v' }]
    const ui = render(<RoleVoiceEditor id="v" data={{ kind: 'video', speakerName: '小雨,小雪' }} readOnly />)
    expect(ui.getByRole('alert').textContent).toContain('小雨：未绑定唯一可用音色；小雪：未连接角色卡')
  })
})
