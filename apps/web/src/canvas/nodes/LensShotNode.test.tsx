// @vitest-environment jsdom
import React, { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { Node } from '@xyflow/react'
import { collectConfirmedShotPromptRefs, collectExplicitShotPromptKeys, collectShotPromptAssets, saveShotPromptReferences, ShotPromptEditor, shotPromptForModel, subscribeShotStatus, type LensShotRef } from './LensShotNode'
import { listStoryboards, removeShotReferenceRelations } from '../../api/lens'
import { readPromptDOM } from './taskNode/components/PromptReferenceEditor'

const canvas = vi.hoisted(() => ({
  nodes: [] as Node[], edges: [],
  updateNodeData: (id: string, patch: Record<string, unknown>) => {
    canvas.nodes = canvas.nodes.map(node => node.id === id ? { ...node, data: { ...node.data, ...patch } } : node)
  },
}))
vi.mock('../store', () => ({ useRFStore: { getState: () => canvas } }))
vi.mock('../../ui/uiStore', () => ({ useUIStore: vi.fn() }))
vi.mock('../../api/lens', () => ({ listStoryboards: vi.fn(), removeShotReferenceRelations: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../api/server', () => ({}))
vi.mock('../../config/useModelOptions', () => ({}))
vi.mock('./taskNodeHelpers', () => ({}))
vi.mock('./taskNode/components/VideoFramePreview', () => ({}))
vi.mock('../components/LensReferencePicker', () => ({}))

describe('分镜生成状态共享轮询', () => {
  const list = vi.mocked(listStoryboards)
  afterEach(() => {
    list.mockReset()
    vi.useRealTimers()
  })

  it('同一剧集共用查询，只通知终态分镜，最后一个终态后停表', async () => {
    vi.useFakeTimers()
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = subscribeShotStatus('剧一', 1, '节点甲', '1', first)
    const offSecond = subscribeShotStatus('剧一', 1, '节点乙', '2', second)
    try {
      list.mockResolvedValueOnce([{ id: '1', videoStatus: 2 }, { id: '2', videoStatus: 4 }])
      list.mockResolvedValueOnce([{ id: '2', videoStatus: 3 }])
      await vi.advanceTimersByTimeAsync(15_000)
      expect(list).toHaveBeenCalledTimes(1)
      expect(list).toHaveBeenCalledWith('剧一', 1)
      expect(first).toHaveBeenCalledTimes(1)
      expect(first).toHaveBeenCalledWith(2)
      expect(second).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(second).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledWith(3)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(list).toHaveBeenCalledTimes(2)
    } finally { offFirst(); offSecond() }
  })

  it('缺少分镜或查询失败时退避，到达上限继续重试，恢复后回到十五秒', async () => {
    vi.useFakeTimers()
    const done = vi.fn()
    const off = subscribeShotStatus('剧二', 2, '节点甲', '1', done)
    try {
      list.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('网络暂不可用'))
        .mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: '1', videoStatus: 1 }])
        .mockResolvedValueOnce([{ id: '1', videoStatus: 2 }])
      for (const [index, delay] of [15_000, 30_000, 60_000, 60_000, 15_000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(list).toHaveBeenCalledTimes(index)
        await vi.advanceTimersByTimeAsync(1)
        expect(list).toHaveBeenCalledTimes(index + 1)
      }
      expect(done).toHaveBeenCalledTimes(1)
      expect(done).toHaveBeenCalledWith(2)
    } finally { off() }
  })

  it('最后一个订阅退出后忽略在途响应', async () => {
    vi.useFakeTimers()
    let resolve: (shots: Awaited<ReturnType<typeof listStoryboards>>) => void = () => {}
    list.mockImplementationOnce(() => new Promise(result => { resolve = result }))
    const done = vi.fn()
    const off = subscribeShotStatus('剧三', 3, '节点甲', '1', done)
    try {
      await vi.advanceTimersByTimeAsync(15_000)
      off()
      resolve([{ id: '1', videoStatus: 2 }])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(list).toHaveBeenCalledTimes(1)
      expect(done).not.toHaveBeenCalled()
    } finally { off() }
  })
})

function asset(id: string, category: number, label: string, fields: Record<string, unknown> = {}): Node {
  return { id: category + ':' + id, type: 'taskNode', position: { x: 0, y: 0 }, data: {
    source: 'lens_projection', entityId: id, assetCategory: category, label, ...fields,
  } }
}

function Composer({ initial = '', mode = 'prompt', refs = [] }: { initial?: string; mode?: 'prompt' | 'script'; refs?: LensShotRef[] }) {
  const [value, setValue] = useState(initial)
  return <ShotPromptEditor mode={mode} value={value} refs={refs} onChange={setValue} />
}

/** jsdom 不执行输入默认动作，模拟浏览器更新文本和光标后派发 input。 */
function enterText(editor: HTMLElement, text: string, caret = text.length): void {
  editor.focus()
  const node = document.createTextNode(text)
  editor.replaceChildren(node)
  window.getSelection()?.collapse(node, caret)
  fireEvent.input(editor)
}

afterEach(() => { cleanup(); canvas.nodes = []; vi.clearAllMocks() })

describe('分镜提示词会话资产引用', () => {
  const role = asset('role-1', 1, '林岚', { imageUrl: '/role.png', sourceProjectId: 'drama-a' })
  const scene = asset('scene-1', 2, '旧仓库', { imageUrl: '/scene.png', sourceProjectId: 'drama-a' })
  const propWithoutImage = asset('prop-1', 3, '旧相机', { sourceProjectId: 'drama-a' })
  const roleToken = '@[lens-asset:1:role-1:%E6%9E%97%E5%B2%9A]'
  const sceneToken = '@[lens-asset:2:scene-1:%E6%97%A7%E4%BB%93%E5%BA%93]'

  it('按身份去重，并仅返回当前剧节点资产', () => {
    const otherDrama = asset('role-1', 1, '林岚', { imageUrl: '/other.png', sourceProjectId: 'drama-b' })
    expect(collectConfirmedShotPromptRefs(roleToken + ' ' + roleToken + ' ' + sceneToken, [role, scene, otherDrama], 'drama-a'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'role-1', category: 1, name: '林岚', imgUrl: '/role.png' }),
        expect.objectContaining({ id: 'scene-1', category: 2, name: '旧仓库', imgUrl: '/scene.png' }),
      ]))
    expect(collectConfirmedShotPromptRefs(roleToken + ' ' + roleToken, [role, scene, otherDrama], 'drama-a')).toHaveLength(1)
  })

  it('没有确认 token 或只有裸文本时返回空引用', () => {
    expect(collectConfirmedShotPromptRefs('林岚走进旧仓库', [role, scene], 'drama-a')).toEqual([])
    expect(collectConfirmedShotPromptRefs('', [role, scene], 'drama-a')).toEqual([])
  })

  it('对不属于当前剧或已离开画布的确认身份显式失败', () => {
    expect(() => collectConfirmedShotPromptRefs(roleToken, [role], 'drama-b')).toThrow(/资产已离开当前画布/)
    expect(() => collectConfirmedShotPromptRefs(roleToken, [], 'drama-a')).toThrow(/资产已离开当前画布/)
  })

  it('对无图资产及损坏的会话标记显式失败', () => {
    const propToken = '@[lens-asset:3:prop-1:%E6%97%A7%E7%9B%B8%E6%9C%BA]'
    expect(() => collectConfirmedShotPromptRefs(propToken, [propWithoutImage], 'drama-a')).toThrow(/尚无参考图片/)
    expect(() => collectConfirmedShotPromptRefs('@[lens-asset:1:role-1:%GG]', [role], 'drama-a')).toThrow(/资产标记无效/)
    expect(() => collectConfirmedShotPromptRefs('@[lens-asset:bad', [role], 'drama-a')).toThrow(/资产标记无效/)
  })
})

describe('保存时同步删除正文关联', () => {
  const role = { id: '1', category: 1, name: '小明' }
  const manual = { id: '2', category: 2, name: '仓库' }
  const staging = { id: '3', category: 4, name: '站位图' }
  const setup = (prompt: string) => {
    const refs = [role, manual, staging]
    canvas.nodes = [{ id: 'shot', position: { x: 0, y: 0 }, data: { entityId: '10', sourceProjectId: '720', refs } },
      asset(role.id, role.category, role.name, { sourceProjectId: '720' })]
    return collectExplicitShotPromptKeys(prompt, refs)
  }

  it('删掉一个重复引用仍保留，删最后一个仅断开关联，保留手动参考和资产节点', async () => {
    const keys = setup('@小明，又见@小明。仓库是普通正文。')
    const saveBody = vi.fn().mockResolvedValue(undefined)
    await saveShotPromptReferences('shot', '720', '10', '@小明。', keys, saveBody)
    expect(removeShotReferenceRelations).not.toHaveBeenCalled()
    await saveShotPromptReferences('shot', '720', '10', '仓库', keys, saveBody)
    expect(removeShotReferenceRelations).toHaveBeenCalledTimes(1)
    expect(removeShotReferenceRelations).toHaveBeenCalledWith('720', '10', [{ assetId: role.id, assetCategory: role.category }])
    expect(canvas.nodes[0].data.refs).toEqual([manual, staging])
    expect(canvas.nodes[1].data.entityId).toBe(role.id)
  })

  it('同名完整引用不猜，按身份的会话 token 可确定关联', () => {
    const homonym = { ...role, category: 3 }
    expect(collectExplicitShotPromptKeys('@小明；小明；@小明明', [role, homonym])).toEqual(new Set())
    expect(collectExplicitShotPromptKeys('@[lens-asset:1:1:%E5%B0%8F%E6%98%8E]', [role, homonym])).toEqual(new Set(['1:1']))
  })

  it('正文保存失败不删除关联，断开失败保留待删除身份供重试', async () => {
    const keys = setup('@小明。')
    const saveBody = vi.fn().mockRejectedValueOnce(new Error('正文失败')).mockResolvedValue(undefined)
    const save = () => saveShotPromptReferences('shot', '720', '10', '', keys, saveBody)
    await expect(save()).rejects.toThrow('正文失败')
    expect(removeShotReferenceRelations).not.toHaveBeenCalled()
    vi.mocked(removeShotReferenceRelations).mockRejectedValueOnce(new Error('断开失败'))
    await expect(save()).rejects.toThrow('断开失败')
    expect(keys).toEqual(new Set(['1:1']))
    expect(canvas.nodes[0].data.refs).toContain(role)
    await expect(save()).resolves.toBe(true)
    expect(removeShotReferenceRelations).toHaveBeenCalledTimes(2)
    expect(keys.size).toBe(0)
  })

  it('保存正文过程中切换到同节点 ID 的另一剧，不删除新剧关联', async () => {
    const keys = setup('@小明。')
    await expect(saveShotPromptReferences('shot', '720', '10', '', keys, async () => {
      canvas.nodes[0].data.sourceProjectId = '721'
    })).resolves.toBe(false)
    expect(removeShotReferenceRelations).not.toHaveBeenCalled()
    expect(canvas.nodes[0].data.refs).toContain(role)
  })
})

describe('分镜提示词的画布资产候选', () => {
  it('包含角色、子角色、场景、子场景及无图道具，排除站位和普通节点', () => {
    canvas.nodes = [
      asset('1', 1, '小明'), asset('2', 1, '小明', { parentEntityId: '1', cloneName: '外套' }),
      asset('1', 2, '街道'), asset('2', 2, '街道（夜景）', { parentEntityId: '1', variantName: '夜景' }),
      asset('1', 3, '背包'), asset('1', 4, '站位'), asset('3', 1, '普通', { source: '' }),
    ]
    expect(collectShotPromptAssets(canvas.nodes).map(ref => ref.name)).toEqual(['小明', '小明（外套）', '街道', '街道（夜景）', '背包'])
    const ui = render(<Composer />)
    enterText(ui.getByRole('textbox'), '@')
    expect(ui.getAllByRole('option')).toHaveLength(5)
  })

  it('上下键与回车选中同名资产的正确身份，原子缩略图与光标位置正确', () => {
    canvas.nodes = [asset('1', 1, '海边', { imageUrl: '/role.png' }), asset('1', 2, '海边', { imageUrl: '/scene.png' })]
    const ui = render(<Composer />)
    const editor = ui.getByRole('textbox')
    enterText(editor, '前@海 后', 3)
    expect(fireEvent.keyDown(editor, { key: 'ArrowUp' })).toBe(false)
    expect(ui.getAllByRole('option')[1].getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(editor, { key: 'ArrowDown' })
    fireEvent.keyDown(editor, { key: 'ArrowDown' })
    expect(fireEvent.keyDown(editor, { key: 'Enter' })).toBe(false)
    expect(ui.queryByRole('listbox')).toBeNull()
    const chip = editor.querySelector<HTMLElement>('[data-prompt-token]')!
    expect(chip.dataset.promptToken).toContain('lens-asset:2:1:')
    expect(chip.textContent).toBe('海边')
    expect(chip.querySelector('img')?.getAttribute('src')).toContain('/scene.png')
    expect(shotPromptForModel(readPromptDOM(editor))).toBe('前@海边  后')
    const prefix = document.createRange()
    prefix.selectNodeContents(editor)
    const selection = window.getSelection()!
    prefix.setEnd(selection.anchorNode!, selection.anchorOffset)
    expect(readPromptDOM(prefix.cloneContents())).toBe('前' + chip.dataset.promptToken + ' ')
    const saved = readPromptDOM(editor)
    ui.unmount()
    const restored = render(<Composer initial={saved} />)
    expect(restored.getByRole('textbox').querySelector('img')?.getAttribute('src')).toContain('/scene.png')
  })

  it('保留业务正文别名，Esc 保留查询正文，剧本模式不弹候选', () => {
    const refs = [{ category: 1, id: '1', name: '小明（外套）', baseName: '小明', imgUrl: '/role.png' }]
    const ui = render(<Composer initial="小明进门" refs={refs} />)
    const editor = ui.getByRole('textbox')
    expect(editor.querySelector('[data-prompt-token]')?.textContent).toBe('小明（外套）')
    enterText(editor, '@待搜索')
    expect(ui.getByRole('listbox')).toBeTruthy()
    expect(fireEvent.keyDown(editor, { key: 'Escape' })).toBe(false)
    expect(ui.queryByRole('listbox')).toBeNull()
    expect(readPromptDOM(editor)).toBe('@待搜索')
    ui.unmount()
    const script = render(<Composer mode="script" />)
    enterText(script.getByRole('textbox'), '@')
    expect(script.queryByRole('listbox')).toBeNull()
  })

  it('不会选中已离开画布的资产，输入法确认键不提交候选', () => {
    canvas.nodes = [asset('1', 1, '小明')]
    const ui = render(<Composer />)
    const editor = ui.getByRole('textbox')
    enterText(editor, '@小')
    expect(fireEvent.keyDown(editor, { key: 'Enter', isComposing: true })).toBe(true)
    expect(ui.getByRole('option')).toBeTruthy()
    canvas.nodes = []
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(readPromptDOM(editor)).toBe('@小')
    expect(ui.queryByRole('listbox')).toBeNull()
  })

  it('同名资产只在当前会话按身份选择，重开不猜测，JSON 名称保持合法', () => {
    canvas.nodes = [asset('1', 1, '引号"角色'), asset('2', 1, '引号"角色')]
    const ui = render(<Composer />)
    const json = '{"prompt":"@引号"}'
    enterText(ui.getByRole('textbox'), json, json.indexOf('号') + 1)
    expect(ui.getAllByRole('option')).toHaveLength(2)
    fireEvent.keyDown(ui.getByRole('textbox'), { key: 'Enter' })
    const saved = readPromptDOM(ui.getByRole('textbox'))
    expect(saved).toContain('@[')
    const businessPrompt = shotPromptForModel(saved)
    expect(businessPrompt).not.toContain('lens-asset:')
    expect(JSON.parse(businessPrompt)).toEqual({ prompt: '@引号"角色 ' })
    ui.unmount()
    const reopened = render(<Composer initial={businessPrompt} refs={[{ id: '2', category: 1, name: '引号"角色' }]} />)
    expect(reopened.getByRole('textbox').querySelectorAll('[data-prompt-token]')).toHaveLength(0)
  })

  it('原子引用后接分号及空格退格不弹出候选', () => {
    canvas.nodes = [asset('1', 1, '小明')]
    for (const separator of [';', '；']) {
      const token = '@[lens-asset:1:1:%E5%B0%8F%E6%98%8E]'
      const ui = render(<Composer initial={token + separator} />)
      const editor = ui.getByRole('textbox')
      expect(editor.querySelectorAll('[data-prompt-token]')).toHaveLength(1)
      const text = editor.lastChild as Text
      text.data += ' '
      window.getSelection()?.collapse(text, text.length)
      fireEvent.input(editor)
      expect(ui.queryByRole('listbox')).toBeNull()
      text.data = text.data.slice(0, -1)
      fireEvent.input(editor)
      expect(ui.queryByRole('listbox')).toBeNull()
      ui.unmount()
    }
  })

  it('旧名称跨分号后不重新解析，新 @ 查询仍可筛选选择', () => {
    canvas.nodes = [asset('1', 1, '小明')]
    const ui = render(<Composer initial={'@小明；'} />)
    const editor = ui.getByRole('textbox')
    expect(editor.querySelectorAll('[data-prompt-token]')).toHaveLength(1)
    const text = editor.lastChild as Text
    text.data += ' '
    window.getSelection()?.collapse(text, text.length)
    fireEvent.input(editor)
    expect(ui.queryByRole('listbox')).toBeNull()
    enterText(editor, '@小')
    expect(ui.getByRole('listbox')).toBeTruthy()
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(readPromptDOM(editor)).toContain('@[lens-asset:1:1:')
  })
  it.each([';', '；'])('按退格删除已恢复引用后面的 %s 和空格时不重开候选', separator => {
    const ui = render(<Composer initial={'@小明' + separator + ' '} refs={[{ category: 1, id: '1', name: '小明' }]} />)
    const editor = ui.getByRole('textbox')
    editor.focus()
    expect(editor.querySelector('[data-prompt-token]')).not.toBeNull()
    const record = () => {
      const selection = window.getSelection()!
      const prefix = document.createRange()
      prefix.selectNodeContents(editor)
      prefix.setEnd(selection.anchorNode!, selection.anchorOffset)
      return [readPromptDOM(editor), readPromptDOM(prefix.cloneContents()).length, Boolean(ui.queryByRole('listbox'))]
    }
    const suffix = editor.lastChild as Text
    const snapshots = []
    for (const index of [2, 1]) {
      window.getSelection()!.collapse(suffix, index)
      snapshots.push(record())
      expect(fireEvent.keyDown(editor, { key: 'Backspace' })).toBe(true)
      suffix.deleteData(index - 1, 1)
      window.getSelection()!.collapse(suffix, index - 1)
      fireEvent.input(editor, { inputType: 'deleteContentBackward' })
      snapshots.push(record())
    }
    expect(snapshots).toEqual([
      ['@小明' + separator + ' ', 5, false], ['@小明' + separator, 4, false],
      ['@小明' + separator, 4, false], ['@小明', 3, false],
    ])
  })


  it.each([';', '；'])('恢复分号 %s 后连续出现且紧接中文正文的显式引用', separator => {
    canvas.nodes = [asset('1', 1, '壮汉', { imageUrl: '/strong.png' })]
    const refs = [{ id: '2', category: 1, name: '陈渊', imgUrl: '/chen.png' }]
    const value = '镜头拉近' + separator + '@壮汉又在@陈渊、@陈渊在院落中' + separator + '@壮汉@陈渊'
    const ui = render(<Composer initial={value} refs={refs} />)
    const editor = ui.getByRole('textbox')
    const chips = Array.from(editor.querySelectorAll('[data-prompt-token]'))
    expect(chips.map(chip => chip.textContent)).toEqual(['壮汉', '陈渊', '陈渊', '壮汉', '陈渊'])
    expect(chips.map(chip => chip.querySelector('img')?.getAttribute('src')?.split('?')[0]))
      .toEqual(['/strong.png', '/chen.png', '/chen.png', '/strong.png', '/chen.png'])
    expect(readPromptDOM(editor)).toBe(value)
    expect(ui.queryByRole('listbox')).toBeNull()
  })

  it('最长已知名称优先，较长名称重名时不回退成短名', () => {
    canvas.nodes = [asset('1', 1, '小明'), asset('2', 1, '小明明'), asset('3', 2, '小明月'), asset('4', 3, '小明月')]
    const value = '@小明明走来；@小明月走来；@小明（外套）走来'
    const ui = render(<Composer initial={value} />)
    const editor = ui.getByRole('textbox')
    expect(Array.from(editor.querySelectorAll('[data-prompt-token]'), chip => chip.textContent)).toEqual(['小明明'])
    expect(readPromptDOM(editor)).toBe(value)
  })

  it('保留未知的重复字名称及子造型', () => {
    canvas.nodes = [asset('1', 1, '小明')]
    const ui = render(<Composer initial="@小明明 @小明（外套）" />)
    expect(ui.getByRole('textbox').querySelector('[data-prompt-token]')).toBeNull()
    ui.unmount()
    const exact = render(<Composer initial="镜头对准@小明。" />)
    expect(exact.getByRole('textbox').querySelector('[data-prompt-token]')?.textContent).toBe('小明')
  })

  it('未识别的显式段不吞掉内部别名，段外正文保留别名匹配', () => {
    const refs = [{ id: '1', category: 1, name: '小明（外套）', baseName: '小明' }]
    const ui = render(<Composer initial="@未知小明 小明进门" refs={refs} />)
    const editor = ui.getByRole('textbox')
    const chips = Array.from(editor.querySelectorAll<HTMLElement>('[data-prompt-token]'))
    expect(chips.map(chip => chip.textContent)).toEqual(['小明（外套）'])
    expect(chips.map(chip => chip.dataset.promptToken)).toEqual(['@小明（外套）'])
    expect(readPromptDOM(editor)).toBe('@未知小明 @小明（外套）进门')
  })

  it('显式业务名逐位置判断边界，完整名称仍可匹配', () => {
    const refs = [{ id: '1', category: 1, name: '小明' }]
    const ui = render(<Composer initial="@小明明 @小明（外套） @小明。" refs={refs} />)
    const editor = ui.getByRole('textbox')
    expect(editor.querySelectorAll('[data-prompt-token]')).toHaveLength(1)
    expect(editor.firstChild?.textContent).toBe('@小明明 @小明（外套） ')
  })

  it('复制和剪切输出可读名称且清除无效会话标记', () => {
    canvas.nodes = [asset('1', 1, '小明')]
    const ui = render(<Composer />)
    const editor = ui.getByRole('textbox')
    enterText(editor, '@小')
    fireEvent.keyDown(editor, { key: 'Enter' })
    const selection = window.getSelection()!
    selection.selectAllChildren(editor)
    const setData = vi.fn()
    const clipboardData = { setData }
    fireEvent.copy(editor, { clipboardData })
    expect(setData).toHaveBeenLastCalledWith('text/plain', '@小明 ')
    const original = Object.getOwnPropertyDescriptor(document, 'execCommand')
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => {
      selection.getRangeAt(0).deleteContents()
      return true
    } })
    try {
      fireEvent.cut(editor, { clipboardData })
      expect(setData).toHaveBeenCalledTimes(2)
      expect(setData).toHaveBeenLastCalledWith('text/plain', '@小明 ')
      expect(readPromptDOM(editor)).toBe('')
    } finally {
      if (original) Object.defineProperty(document, 'execCommand', original)
      else Reflect.deleteProperty(document, 'execCommand')
    }
    expect(shotPromptForModel('@[lens-asset:1:1:%GG] @[lens-asset:bad')).toBe('@ @')
  })
})
