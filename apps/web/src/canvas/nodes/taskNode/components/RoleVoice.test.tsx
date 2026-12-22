import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import type { Edge } from '@xyflow/react'
import { roleName, rolePatch, speakerList } from '../roleVoice'
import { RoleVoiceBadge, RoleVoiceEditor } from './RoleVoice'
import { ShotSpeakerButton } from './ShotSpeakerButton'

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
  it('逐镜开关只响应当前角色，不触发缩略图预览', () => {
    const preview = vi.fn(), toggle = vi.fn()
    const ui = render(<div onClick={preview}><ShotSpeakerButton active={false} onToggle={toggle} /></div>)
    const icon = ui.getByRole('button')
    expect(icon.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(icon)
    expect(toggle).toHaveBeenCalledOnce()
    expect(preview).not.toHaveBeenCalled()
  })
  it('只读时仍点亮说话者，但不能修改', () => {
    const toggle = vi.fn()
    const ui = render(<ShotSpeakerButton active disabled onToggle={toggle} />)
    expect(ui.getByRole('button').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(ui.getByRole('button'))
    expect(toggle).not.toHaveBeenCalled()
  })
})
