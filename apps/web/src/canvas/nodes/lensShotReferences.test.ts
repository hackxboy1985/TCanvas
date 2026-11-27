import { describe, expect, it, vi } from 'vitest'
import type { Node, Edge, Connection } from '@xyflow/react'
import { connectShotReferences, ReferenceCategory } from './lensShotReferences'
import { addShotReferenceRelations } from '../../api/lens'

const canvas = vi.hoisted(() => ({ nodes: [] as Node[], edges: [] as Edge[], onConnect: vi.fn(), updateNodeData: vi.fn() }))
vi.mock('../store', () => ({ useRFStore: { getState: () => canvas } }))
vi.mock('../../api/lens', () => ({ addShotReferenceRelations: vi.fn().mockResolvedValue(undefined), listReferenceAssets: vi.fn().mockResolvedValue([]), removeShotReferenceRelations: vi.fn() }))

describe('分镜引用同剧校验', () => {
  it('跨剧同 ID 节点排在前面时选择当前剧资产', async () => {
    const target: Node = { id: 'shot', position: { x: 0, y: 0 }, data: { entityId: '10', sourceProjectId: '720', refs: [] } }
    const asset = { category: ReferenceCategory.Role, id: '1', name: '角色', imgUrl: '/role.png' }
    const source = (id: string, projectId: string): Node => ({ id, position: { x: 0, y: 0 }, data: { assetCategory: asset.category, entityId: asset.id, sourceProjectId: projectId } })
    canvas.nodes = [target, source('foreign-role', '721'), source('local-role', '720')]
    await connectShotReferences(target.id, [asset])
    expect(addShotReferenceRelations).toHaveBeenCalledWith('720', '10', [{ assetCategory: asset.category, assetId: asset.id }])
    expect(canvas.onConnect).toHaveBeenCalledTimes(1)
    expect(canvas.onConnect).toHaveBeenCalledWith({ source: 'local-role', sourceHandle: 'out-image', target: 'shot', targetHandle: null } satisfies Connection)
  })
})
