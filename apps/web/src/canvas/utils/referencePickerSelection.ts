import type { Node } from '@xyflow/react'

/** 参考选择期间仅高亮目标节点；非参考模式沿用节点原有选中态。 */
export function resolveReferencePickerSelected(
  node: Pick<Node, 'id' | 'selected'>,
  targetNodeId: string,
): boolean | undefined {
  return targetNodeId ? node.id === targetNodeId : node.selected
}
