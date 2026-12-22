import React from 'react'
import { useNodeConnections, useNodesData } from '@xyflow/react'
import { useRFStore } from '../../../store'
import { audioChoices, roleName, rolePatch, voiceGraph } from '../roleVoice'
import './RoleVoice.css'

/** 标题只订阅直连节点，不在每张角色卡扫描全图。 */
export function RoleVoiceBadge({ id }: { id: string }) {
  const inputs = useNodeConnections({ id, handleType: 'target' })
  const audio = audioChoices(useNodesData(inputs.map(edge => edge.source)))
  const voice = audio.length === 1 ? audio[0] : undefined
  const player = React.useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => { setPlaying(false); setFailed(false) }, [voice?.url])
  if (!voice?.url) return <span className="tc-voice-status">{audio.length > 1 ? '音色冲突' : '未绑定音色'}</span>
  return <button className="tc-voice-preview nodrag nopan" type="button" title={voice.label}
    onDoubleClick={event => event.stopPropagation()}
    onClick={event => {
      event.stopPropagation()
      const element = player.current
      if (!element) return
      if (!element.paused) return element.pause()
      setFailed(false)
      void element.play().catch(() => setFailed(true))
    }}>
    {failed ? '试听失败，重试' : playing ? '暂停' : '试听'} · {voice.label}
    <audio className="tc-voice-sample" key={voice.url} ref={player} preload="none" src={voice.url}
      onPlaying={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
  </button>
}

type EditorProps = { id: string; data: Record<string, unknown>; readOnly: boolean }

/** 仅在单选编辑区挂载，连线和节点更新均通过画布已有接口保存。 */
export function RoleVoiceEditor({ id, data, readOnly }: EditorProps) {
  const nodes = useRFStore(state => state.nodes)
  const edges = useRFStore(state => state.edges)
  const { audio, bindings } = React.useMemo(() => voiceGraph(nodes, edges, id), [nodes, edges, id])
  const name = roleName(data)
  const [draft, setDraft] = React.useState(name)
  const [error, setError] = React.useState('')
  React.useEffect(() => { setDraft(name); setError('') }, [name, id])
  const patch = rolePatch(draft)
  const save = (values: Record<string, unknown>) => useRFStore.getState().updateNodeData(id, values)
  const connect = (source: string) => {
    setError('')
    const store = useRFStore.getState()
    if (!store.edges.some(edge => edge.source === source && edge.target === id)) {
      store.onConnect({ source, target: id, sourceHandle: 'out-audio', targetHandle: 'in-image' })
    }
    if (useRFStore.getState().edges.some(edge => edge.source === source && edge.target === id)) return true
    setError('连线失败，请检查节点和连接端口')
    return false
  }
  return <fieldset className="tc-voice-editor nodrag nopan nowheel" disabled={readOnly}
    onKeyDown={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
      <input className="tc-voice-name" aria-label="角色名" placeholder="角色名" value={draft}
        onChange={event => setDraft(event.target.value)} />
      <button className="tc-voice-action" type="button" disabled={!patch || (name === draft.trim() && data.assetKind === 'ROLE')}
        onClick={() => { if (patch) save(patch) }}>{name ? '保存角色名' : '设为角色'}</button>
      {draft && !patch && <span className="tc-voice-warning">角色名不能为空或包含逗号</span>}
      {name && <select className="tc-voice-select" aria-label="绑定音色" value={bindings.length === 1 ? bindings[0].audioId : ''}
        onChange={event => {
          const source = event.target.value
          if (source && !connect(source)) return
          for (const binding of bindings) {
            if (binding.audioId !== source) useRFStore.getState().deleteEdge(binding.edgeId)
          }
        }}>
        <option className="tc-voice-option" value="">{bindings.length > 1 ? '音色冲突，请重选' : bindings.length ? '解除绑定' : audio.length ? '选择音色' : '请先添加音频节点'}</option>
        {audio.map(item => <option className="tc-voice-option" key={item.id} value={item.id} disabled={!item.url}>
          {item.label}{!item.url && '（无音频地址）'}
        </option>)}
      </select>}

    {error && <span className="tc-voice-warning" role="alert">{error}</span>}
  </fieldset>
}
