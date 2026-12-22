import React from 'react'
import { useNodeConnections, useNodesData } from '@xyflow/react'
import { useRFStore } from '../../../store'
import { audioChoices, roleName, rolePatch, speakerIssue, speakerList, voiceGraph } from '../roleVoice'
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
  const { audio, roles, bindings } = React.useMemo(() => voiceGraph(nodes, edges, id), [nodes, edges, id])
  const name = roleName(data)
  const [draft, setDraft] = React.useState(name)
  const [error, setError] = React.useState('')
  React.useEffect(() => { setDraft(name); setError('') }, [name, id])
  const speakers = speakerList(data.speakerName)
  const patch = rolePatch(draft)
  const warnings = speakers?.flatMap(speaker => {
    const issue = speakerIssue(speaker, roles)
    return issue ? [speaker + '：' + issue] : []
  })
  const save = (values: Record<string, unknown>) => useRFStore.getState().updateNodeData(id, values)
  const connect = (source: string, voice: boolean) => {
    setError('')
    const store = useRFStore.getState()
    if (!store.edges.some(edge => edge.source === source && edge.target === id)) {
      store.onConnect({ source, target: id, sourceHandle: voice ? 'out-audio' : 'out-image', targetHandle: voice ? 'in-image' : 'in-any' })
    }
    if (useRFStore.getState().edges.some(edge => edge.source === source && edge.target === id)) return true
    setError('连线失败，请检查节点和连接端口')
    return false
  }
  return <fieldset className="tc-voice-editor nodrag nopan nowheel" disabled={readOnly}
    onKeyDown={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
    {data.kind === 'image' ? <>
      <input className="tc-voice-name" aria-label="角色名" placeholder="角色名" value={draft}
        onChange={event => setDraft(event.target.value)} />
      <button className="tc-voice-action" type="button" disabled={!patch || (name === draft.trim() && data.assetKind === 'ROLE')}
        onClick={() => { if (patch) save(patch) }}>{name ? '保存角色名' : '设为角色'}</button>
      {draft && !patch && <span className="tc-voice-warning">角色名不能为空或包含逗号</span>}
      {name && <select className="tc-voice-select" aria-label="绑定音色" value={bindings.length === 1 ? bindings[0].audioId : ''}
        onChange={event => {
          const source = event.target.value
          if (source && !connect(source, true)) return
          for (const binding of bindings) {
            if (binding.audioId !== source) useRFStore.getState().deleteEdge(binding.edgeId)
          }
        }}>
        <option className="tc-voice-option" value="">{bindings.length > 1 ? '音色冲突，请重选' : bindings.length ? '解除绑定' : audio.length ? '选择音色' : '请先添加音频节点'}</option>
        {audio.map(item => <option className="tc-voice-option" key={item.id} value={item.id} disabled={!item.url}>
          {item.label}{!item.url && '（无音频地址）'}
        </option>)}
      </select>}
    </> : <>
      <span className="tc-voice-title">本镜说话者</span>
      {speakers === undefined && <span className="tc-voice-status">未指定</span>}
      {speakers?.map(speaker => <button className="tc-voice-action" type="button" key={speaker} aria-label={'移除' + speaker}
        onClick={() => save({ speakerName: speakers.filter(item => item !== speaker).join(',') })}>{speaker} ×</button>)}
      <select className="tc-voice-select" aria-label="添加说话者" value="" onChange={event => {
        const role = roles.find(item => item.id === event.target.value)
        if (!role || !connect(role.id, false)) return
        save({ speakerName: [...new Set([...(speakers ?? []), role.name])].join(',') })
      }}>
        <option className="tc-voice-option" disabled value="">{roles.length ? '添加说话者' : '请先将图片设为角色'}</option>
        {roles.map(role => <option className="tc-voice-option" key={role.id} value={role.id}
          disabled={/[,，]/.test(role.name) || (role.connected && speakers?.includes(role.name))}>
          {role.name}{!role.connected && ' · 自动连线'}{!role.bound && ' · 未绑定音色'}
        </option>)}
      </select>
      <button className="tc-voice-action" type="button" aria-pressed={speakers?.length === 0}
        onClick={() => save({ speakerName: '' })}>无台词</button>
      {Boolean(warnings?.length) && <span className="tc-voice-warning" role="alert">{warnings?.join('；')}。请连接角色并绑定音色，否则无法生成视频。</span>}
    </>}
    {error && <span className="tc-voice-warning" role="alert">{error}</span>}
  </fieldset>
}
