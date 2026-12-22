import { afterEach, describe, expect, it, vi } from 'vitest'
import { persistToLocalStorage, restoreFromLocalStorage, sanitizeGraphForCanvas, useRFStore } from '../canvas/store'
import { isImageKind, allowsAudioConnection } from '../canvas/utils/edgeRules'
import { $ } from '../canvas/i18n'
import { listVoices } from './freeformRun'
import { MantineProvider } from '@mantine/core'
import { ReactFlowProvider } from '@xyflow/react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as lens from '../api/lens'
import AudioNode from '../canvas/nodes/AudioNode'

const audio = { kind: 'audio', audioUrl: 'https://example.org/a.mp3', audioId: '9223372036854775807', label: '小雨' }
const role = { kind: 'image', assetKind: 'ROLE', assetName: '甲' }
const store = useRFStore.getState
const connect = (source: string, target: string) => store().onConnect({ source, target, sourceHandle: 'out-audio', targetHandle: 'in-image' })

afterEach(() => {
  useRFStore.setState(useRFStore.getInitialState())
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('自由画布音频', () => {
  it('只接受音频到角色的方向，兼容旧标题，显式资产类型优先', () => {
    expect(isImageKind(audio.kind)).toBe(false)
    expect(allowsAudioConnection(audio, role)).toBe(true)
    expect(allowsAudioConnection(audio, { kind: 'image', label: '角色：甲' })).toBe(true)
    expect(allowsAudioConnection(role, audio)).toBe(false)
    for (const target of [audio, { kind: 'video' }, { kind: 'image' }, { ...role, assetKind: 'PROP', label: '角色：甲' }]) {
      expect(allowsAudioConnection(audio, target)).toBe(false)
    }
  })

  it('创建、改绑和草稿恢复均保留音频字段，不引入图片字段', () => {
    for (const data of [audio, role, { ...audio, label: '新音色' }, { kind: 'image' }]) store().addNode('taskNode', undefined, data)
    const [a, r, b, image] = store().nodes
    connect(a.id, r.id)
    connect(a.id, image.id)
    expect(store().edges.map(edge => edge.target)).toEqual([r.id])
    connect(b.id, r.id)
    persistToLocalStorage()
    const draft = restoreFromLocalStorage()!
    expect(draft.edges.map(edge => edge.source)).toEqual([b.id])
    expect(draft.nodes[0].data).toMatchObject(audio)
    expect(draft.nodes[0].data).not.toHaveProperty('imageUrl')
    store().updateNodeData(b.id, { audioId: undefined, audioUrl: 'https://example.org/local.wav', label: 'local.wav' })
    persistToLocalStorage()
    expect(restoreFromLocalStorage()!.nodes[2].data).not.toHaveProperty('audioId')
    expect(sanitizeGraphForCanvas({ ...draft, edges: [{ id: 'bad', source: a.id, target: image.id }] }).edges).toEqual([])
  })

  it('节点选择系统音色后可上传替换，不再保存系统编号或显示图片', async () => {
    store().addNode('taskNode', undefined, { kind: 'audio' })
    const { id, data } = store().nodes[0]
    const rows = [{ audioId: audio.audioId, url: audio.audioUrl, name: audio.label }]
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 200, data: { rows, total: 1 } })))
    const upload = vi.spyOn(lens, 'uploadLensCanvasAssetFile').mockResolvedValue({ key: 'local', url: 'https://example.org/local.wav' })
    const node = () => <MantineProvider><ReactFlowProvider>
      <AudioNode id={id} data={store().nodes[0].data} type="taskNode" selected={false} isConnectable draggable selectable deletable dragging={false} zIndex={1} positionAbsoluteX={0} positionAbsoluteY={0} />
    </ReactFlowProvider></MantineProvider>
    const view = render(node())
    expect(data.kind).toBe('audio')
    fireEvent.click(screen.getByText('音色库'))
    fireEvent.click(await screen.findByText($('使用')))
    expect(store().nodes[0].data).toMatchObject(audio)
    view.rerender(node())
    expect(view.container.querySelector('audio')?.src).toBe(audio.audioUrl)
    expect(view.container.querySelector('img')).toBeNull()
    const file = new File(['sample'], 'local.wav', { type: 'audio/wav' })
    fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [file] } })
    await waitFor(() => expect(store().nodes[0].data.audioUrl).toBe('https://example.org/local.wav'))
    expect(upload).toHaveBeenCalledWith(file, file.name)
    expect(store().nodes[0].data.audioId).toBeUndefined()
  })

  it('请求分页时编码关键词并保持大整数编号为字符串', async () => {
    const rows = [{ audioId: audio.audioId, url: audio.audioUrl, name: audio.label }]
    const fetch = vi.fn(async () => Response.json({ code: 200, data: { rows, total: 1 } }))
    vi.stubGlobal('fetch', fetch)
    const result = await listVoices(1, 'a&b', new AbortController().signal)
    expect(fetch).toHaveBeenCalledWith('/api/canvas/freeform/voices?pageNum=1&keyword=a%26b', expect.objectContaining({ method: 'GET' }))
    expect(result.rows).toEqual(rows)
  })
})
