import { afterEach, describe, expect, it, vi } from 'vitest'
import { persistToLocalStorage, restoreFromLocalStorage, sanitizeGraphForCanvas, useRFStore } from '../canvas/store'
import { isImageKind, allowsAudioConnection } from '../canvas/utils/edgeRules'
import { $, getCurrentLanguage, setLanguage } from '../canvas/i18n'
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
  it('音频节点操作、状态和音色库支持中英文切换', () => {
    const initial = getCurrentLanguage()
    try {
      const keys = ['播放', '暂停', '音量', '播放进度', '音色缺少试听地址', '尚未选择音频', '音频无法播放，请检查文件或地址',
        '请选择非空音频文件', '节点已变化，请重新选择音频', '上传音频', '音色库', '搜索音色', '未找到音色', '连接到角色图片节点']
      setLanguage('en')
      for (const key of keys) expect($(key)).toMatch(/^[a-zA-Z][^\u4e00-\u9fff]*$/)
      setLanguage('zh')
      for (const key of keys) expect($(key)).toBe(key)
    } finally {
      setLanguage(initial)
    }
  })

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
    expect(screen.getByText($('尚未选择音频'))).toBeTruthy()
    fireEvent.click(screen.getByText($('音色库')))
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

  it('真实媒体时钟驱动时间，支持播放、暂停、拖动和调音，换源后清空错误和进度', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    const node = (url: string) => <MantineProvider><ReactFlowProvider>
      <AudioNode id="voice" data={{ ...audio, audioUrl: url }} type="taskNode" selected={false} isConnectable draggable selectable deletable dragging={false} zIndex={1} positionAbsoluteX={0} positionAbsoluteY={0} />
    </ReactFlowProvider></MantineProvider>
    const view = render(node(' '))
    expect(screen.getByText($('音色缺少试听地址'))).toBeTruthy()
    expect(screen.getByLabelText($('播放')).hasAttribute('disabled')).toBe(true)
    view.rerender(node(audio.audioUrl))
    const media = view.container.querySelector('audio')!
    Object.defineProperty(media, 'duration', { value: 74.2 })
    fireEvent.loadedMetadata(media)
    const seek = screen.getByLabelText($('播放进度'))
    expect(seek.closest('.nodrag.nopan.nowheel')).toBeTruthy()
    fireEvent.click(screen.getByLabelText($('播放')))
    expect(play).toHaveBeenCalledOnce()
    Object.defineProperty(media, 'paused', { value: false })
    fireEvent.play(media)
    media.currentTime = 12.4
    fireEvent.timeUpdate(media)
    expect(screen.getByText('00:12 / 01:14')).toBeTruthy()
    fireEvent.change(seek, { target: { value: '32.5' } })
    expect(media.currentTime).toBe(32.5)
    fireEvent.change(screen.getByLabelText($('音量')), { target: { value: '0.3' } })
    expect(media.volume).toBe(0.3)
    fireEvent.click(screen.getByLabelText($('暂停')))
    expect(pause).toHaveBeenCalledOnce()
    fireEvent.pause(media)
    fireEvent.error(media)
    expect(screen.getByRole('alert').textContent).toBe($('音频无法播放，请检查文件或地址'))
    view.rerender(node('https://example.org/local.wav'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('00:00 / --:--')).toBeTruthy()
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
