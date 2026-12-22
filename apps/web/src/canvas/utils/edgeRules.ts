import { roleName } from '../nodes/taskNode/roleVoice'
import { getTaskNodeCoreType } from '../nodes/taskNodeSchema'

type EdgeRuleMap = Record<string, string[]>

const defaultEdgeRules: EdgeRuleMap = {
  text: ['image', 'video'],
  image: ['image', 'storyboard', 'video'],
  storyboard: ['image', 'video'],
  video: ['video'],
  audio: ['image'],
}

export const buildEdgeValidator =
  (rules: EdgeRuleMap = defaultEdgeRules) =>
  (sourceKind?: string | null, targetKind?: string | null) => {
    if (!sourceKind || !targetKind) return true
    const normalizedSourceKind = getTaskNodeCoreType(sourceKind)
    const normalizedTargetKind = getTaskNodeCoreType(targetKind)
    const targets = rules[normalizedSourceKind]
    if (!targets) return true
    return targets.includes(normalizedTargetKind)
  }

/** 音频只出不进；显式分类优先，老画布使用「角色：名称」标签。 */
export function allowsAudioConnection(source: Record<string, unknown>, target: Record<string, unknown>): boolean {
  if (target.kind === 'audio') return false
  if (source.kind !== 'audio') return true
  return Boolean(roleName(target))
}

export const isImageKind = (kind?: string | null) => getTaskNodeCoreType(kind) === 'image'
