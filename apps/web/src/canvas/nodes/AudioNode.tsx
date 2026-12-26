import { useRef, useState } from 'react'
import { Button, FileButton, Group, Stack, Text } from '@mantine/core'
import { IconMusic } from '@tabler/icons-react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { uploadLensCanvasAssetFile } from '../../api/lens'
import { useUIStore } from '../../ui/uiStore'
import { toast } from '../../ui/toast'
import { $ } from '../i18n'
import { useCanvasLanguage } from '../i18n/useCanvasLanguage'
import AudioPlayer from './AudioPlayer'
import { useRFStore } from '../store'
import VoicePicker from './VoicePicker'
import './audioNode.css'

/** 音频节点只保存可持久化的资源信息，改绑不改变节点身份和连线。 */
export default function AudioNode({ id, data, selected, isConnectable }: NodeProps) {
  useCanvasLanguage()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const viewOnly = useUIStore(state => state.viewOnly)
  const update = useRFStore(state => state.updateNodeData)
  const player = useRef<HTMLAudioElement>(null)
  const url = typeof data.audioUrl === 'string' ? data.audioUrl.trim() : ''
  const label = String(data.label || $('音频'))

  /** 上传完成后核对节点，避免撤销、删除或切换画布后覆盖别的资源。 */
  async function upload(file: File | null) {
    if (!file || busy || viewOnly) return
    if (!file.type.startsWith('audio/') || !file.size) {
      toast($('请选择非空音频文件'), 'warning')
      return
    }
    setBusy(true)
    try {
      const uploaded = await uploadLensCanvasAssetFile(file, file.name)
      if (useRFStore.getState().nodes.find(node => node.id === id)?.data !== data) {
        throw new Error($('节点已变化，请重新选择音频'))
      }
      update(id, { audioUrl: uploaded.url, audioId: undefined, label: file.name })
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : String(reason), 'error')
    } finally {
      setBusy(false)
    }
  }

  return <Stack className="canvas-audio" data-selected={selected} gap="xs" p="md">
    <Group className="canvas-audio-title" gap="xs" wrap="nowrap">
      <IconMusic className="canvas-audio-icon" size={18} />
      <Text className="canvas-audio-name" truncate fw={600} title={label}>{label}</Text>
    </Group>
    <AudioPlayer key={url} url={url} player={player}
      missing={data.audioId ? $('音色缺少试听地址') : $('尚未选择音频')} />
    {!viewOnly && <Group className="canvas-audio-actions nodrag nopan" gap="xs">
      <FileButton accept="audio/*" onChange={upload}>
        {props => <Button className="canvas-audio-upload" {...props} loading={busy} size="xs" variant="light">{$('上传音频')}</Button>}
      </FileButton>
      <Button className="canvas-audio-library" size="xs" disabled={busy} onClick={() => { player.current?.pause(); setOpen(true) }}>{$('音色库')}</Button>
    </Group>}
    <Text className="canvas-audio-hint" size="xs">{$('连接到角色图片节点')}</Text>
    <Handle className="tc-handle canvas-audio-out" type="source" id="out-audio" position={Position.Right}
      data-handle-type="audio" isConnectable={isConnectable && !viewOnly} />
    {open && !viewOnly && <VoicePicker onClose={() => setOpen(false)} onSelect={voice => {
      update(id, { audioId: voice.audioId, audioUrl: voice.url, label: voice.name })
      setOpen(false)
    }} />}
  </Stack>
}
