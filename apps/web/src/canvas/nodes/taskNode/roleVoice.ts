import type { Edge, Node } from '@xyflow/react'

const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''

/** 仅兼容旧角色标题格式，显式的非角色资产不参与匹配。 */
export function roleName(data: Record<string, unknown>): string {
  if (data.kind !== 'image' || (data.assetKind && data.assetKind !== 'ROLE')) return ''
  const label = text(data.label)
  const legacy = label.startsWith('角色：') || label.startsWith('角色:') ? label.slice(3).trim() : ''
  return (data.assetKind === 'ROLE' ? text(data.assetName) : '') || legacy
}

/** 手动命名同步到标题，避免编辑器和上游参考条显示不同名称。 */
export function rolePatch(name: string) {
  const assetName = name.trim()
  if (!assetName || /[,，]/.test(assetName)) return null
  return { assetKind: 'ROLE', assetName, label: '角色：' + assetName, labelI18nKey: undefined, labelI18nParams: undefined }
}

/** 未指定与显式无台词分开处理，名称顺序以用户选择为准。 */
export function speakerList(value: unknown): string[] | undefined {
  return typeof value === 'string' ? [...new Set(value.split(/[,，]/).map(text).filter(Boolean))] : undefined
}

type VoiceNode = Pick<Node, 'id' | 'data'>
export function audioChoices(nodes: VoiceNode[]) {
  return nodes.filter(node => node.data.kind === 'audio').map(({ id, data }) => ({
    id, label: text(data.label) || id, url: text(data.audioUrl),
  }))
}

/** 只沿音频→角色→当前镜头追溯；直连视频的音频不是角色音色。 */
export function voiceGraph(nodes: VoiceNode[], edges: Edge[], target: string) {
  const audio = audioChoices(nodes)
  const byId = new Map(audio.map(item => [item.id, item]))
  const voices = new Map<string, { edgeId: string; audioId: string; url: string }[]>()
  const upstream = new Set<string>()
  for (const edge of edges) {
    if (edge.target === target) upstream.add(edge.source)
    const source = byId.get(edge.source)
    if (!source) continue
    const entries = voices.get(edge.target) ?? []
    entries.push({ edgeId: edge.id, audioId: source.id, url: source.url })
    voices.set(edge.target, entries)
  }
  const roles = nodes.flatMap(({ id, data }) => {
    const name = roleName(data)
    if (!name) return []
    const inputs = voices.get(id) ?? []
    return [{ id, name, connected: upstream.has(id), bound: inputs.length === 1 && Boolean(inputs[0].url) }]
  })
  return { audio, roles, bindings: voices.get(target) ?? [] }
}

/** 已选角色被改名或断线后也要保留原说话者并明确提示。 */
export function speakerIssue(name: string, roles: ReturnType<typeof voiceGraph>['roles']) {
  const matches = roles.filter(role => role.connected && role.name === name)
  if (!matches.length) return '未连接角色卡'
  if (matches.length > 1) return '同名角色冲突'
  return matches[0].bound ? '' : '未绑定唯一可用音色'
}
