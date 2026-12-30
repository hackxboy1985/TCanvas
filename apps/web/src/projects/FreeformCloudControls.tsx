import { useEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject, RefObject } from 'react'
import { Alert, Autocomplete, Button, Group, Loader, Modal, NativeSelect, Stack, Text, TextInput } from '@mantine/core'
import type { CanvasHandle } from '../canvas/Canvas'
import { bindFreeformVideoCanvas } from '../runner/freeformVideoRunner'
import { bindFreeformImageCanvas } from '../runner/freeformImageRunner'
import { useRFStore } from '../canvas/store'
import { useUIStore } from '../ui/uiStore'
import { sanitizeFlowValueForPersistence } from '../canvas/utils/persistenceSanitizer'
import { $ } from '../canvas/i18n'
import {
  canvasHref, deleteCanvas, saveCanvas, type CanvasFlow, type CloudCanvas,
} from './freeformRun'
import { createCanvas, listCanvases, type LibraryCanvas as CanvasSummary } from './freeformCloudLibrary'
import { isInHostIframe } from '../utils/iframeHost'
import './freeformCloudLibrary.css'

declare global {
  interface Window {
    /** 仅嵌入态可编辑云画布提供；不暴露图数据或写入方法。 */
    lensFreeCanvas?: {
      current: () => { freeCanvasId: string; freeCanvasVersion: number } | null
      refresh: (canvasId: string, version: number, onLoaded?: () => void) => boolean
    }
  }
}

/** 只存业务内容与布局，选择、拖拽、自动测量等临时状态不构成编辑。 */
function currentFlow(canvas: CanvasHandle | null, initial: CanvasFlow): CanvasFlow {
  const state = useRFStore.getState()
  return sanitizeFlowValueForPersistence({
    nodes: state.nodes.map(({ selected, dragging, measured, dragHandle, resizing, ...node }) => node),
    edges: state.edges.map(({ selected, ...edge }) => edge),
    viewport: canvas?.getViewport() ?? initial.viewport,
  })
}

/** 云端只手动保存，保存期间继续产生的修改仍需保留离页保护。 */
export function CloudSave({ initial, editor, saveGuard, onRefresh }: {
  initial: CloudCanvas; editor: RefObject<CanvasHandle>; saveGuard?: MutableRefObject<(() => boolean) | null>
  onRefresh?: () => void
}): JSX.Element {
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const version = useRef(initial.version)
  const baseline = useRef('')
  const busy = useRef(false)
  const pendingRefresh = useRef<{ id: string; version: number; onLoaded: () => void } | null>(null)

  useEffect(() => {
    const store = useRFStore.getState()
    // 任务快照里的通用输入端口需映射到编辑器实际提供的端口，保留所有连线。
    const kinds = new Map(initial.flow.nodes.map(node => [node.id, node.data.kind]))
    const edges = initial.flow.edges.map(edge => {
      const target = kinds.get(edge.target)
      if ((target === 'scriptDoc' || target === 'storyboardScript') &&
          (edge.targetHandle === 'in-any' || edge.targetHandle === 'in-image')) {
        return { ...edge, targetHandle: 'in-any-wide' }
      }
      if (target === 'image' && edge.targetHandle === 'in-any') return { ...edge, targetHandle: 'in-image' }
      return edge
    })
    store.load({ ...initial.flow, edges })
    store.clearSelection()
    useRFStore.setState({ historyPast: [], historyFuture: [] })
    useUIStore.getState().setRestoreViewport(initial.flow.viewport)
    version.current = initial.version
    baseline.current = JSON.stringify(currentFlow(null, initial.flow))
    setDirty(false)
    setError('')
    let timer: number | undefined
    // 首次挂载会自动适配视口，并为旧节点补齐默认提示词和尺寸。只在首次交互前接受这些新增默认值。
    let initializing = true
    const finishInitialization = () => { initializing = false }
    const interactions = ['pointerdown', 'keydown', 'beforeinput', 'wheel'] as const
    for (const name of interactions) window.addEventListener(name, finishInitialization, true)
    const changed = () => baseline.current !== JSON.stringify(currentFlow(editor.current, initial.flow))
    const acceptDefaults = (viewportOnly: boolean) => {
      if (!initializing) return
      const previous: CanvasFlow = JSON.parse(baseline.current)
      const current = currentFlow(editor.current, initial.flow)
      previous.viewport = current.viewport
      if (!viewportOnly) {
        const nodes = new Map(current.nodes.map(node => [node.id, node]))
        for (const node of previous.nodes) {
          const data = nodes.get(node.id)?.data
          if (!data) continue
          for (const key of ['systemPrompt', 'nodeWidth', 'nodeHeight']) {
            if (node.data[key] === undefined && data[key] !== undefined) node.data[key] = data[key]
          }
        }
      }
      baseline.current = JSON.stringify(previous)
    }
    // 重启任务前和刷新回包时同步检查，不能依赖防抖后的未保存标记。
    const blocked = () => busy.current || changed()
    if (saveGuard) saveGuard.current = blocked
    // 同源宿主在发消息和点击刷新时同步取当前版本，不能用防抖后的 dirty 或 URL 猜测。
    const bridge = {
      current: () => blocked() ? null : { freeCanvasId: initial.canvasId, freeCanvasVersion: version.current },
      refresh: (canvasId: string, expected: number, onLoaded?: () => void) => {
        if (window.lensFreeCanvas !== bridge || !onRefresh || canvasId !== initial.canvasId ||
            expected !== version.current || blocked()) return false
        pendingRefresh.current = onLoaded ? { id: canvasId, version: expected, onLoaded } : null
        onRefresh()
        return true
      },
    }
    if (isInHostIframe() && initial.editable && onRefresh) window.lensFreeCanvas = bridge
    // 只有同一张画布的更新版本真正加载到编辑器后，才通知宿主刷新完成。
    const pending = pendingRefresh.current
    pendingRefresh.current = null
    if (pending && initial.canvasId === pending.id && initial.version > pending.version) pending.onLoaded()
    const schedule = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setDirty(changed()), 250)
    }
    const stopGraph = useRFStore.subscribe((state, previous) => {
      if (state.nodes !== previous.nodes || state.edges !== previous.edges) {
        acceptDefaults(false)
        schedule()
      }
    })
    const stopViewport = useUIStore.subscribe((state, previous) => {
      if (state.canvasViewport !== previous.canvasViewport) {
        acceptDefaults(true)
        schedule()
      }
    })
    const guard = (event: BeforeUnloadEvent) => {
      if (!busy.current && !changed()) return
      event.preventDefault()
      event.returnValue = true
    }
    // 视频提交与手动保存共用版本、互斥锁和未保存基线，只有当前可编辑画布可发起。
    const unbindVideo = bindFreeformVideoCanvas(initial, save, useRFStore.getState)
    // 图片与视频共用同一张云画布的版本锁和未保存基线，刷新后继续查询在途图片任务。
    const unbindImage = bindFreeformImageCanvas(initial, save, useRFStore.getState)
    window.addEventListener('beforeunload', guard)
    return () => {
      window.clearTimeout(timer)
      unbindVideo()
      unbindImage()
      if (window.lensFreeCanvas === bridge) delete window.lensFreeCanvas
      if (saveGuard) saveGuard.current = null
      for (const name of interactions) window.removeEventListener(name, finishInitialization, true)
      stopGraph()
      stopViewport()
      window.removeEventListener('beforeunload', guard)
    }
  }, [initial, editor, saveGuard, onRefresh])

  const save = async () => {
    if (busy.current) throw new Error($('画布正在保存，请稍后再试'))
    busy.current = true
    setSaving(true)
    setError('')
    try {
      const flow = currentFlow(editor.current, initial.flow)
      const submitted = JSON.stringify(flow)
      const result = await saveCanvas({ ...initial, version: version.current }, flow)
      version.current = result.version
      baseline.current = submitted
      setDirty(JSON.stringify(currentFlow(editor.current, initial.flow)) !== submitted)
      return result
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : $('保存失败'))
      throw reason
    } finally {
      busy.current = false
      setSaving(false)
    }
  }
  return <Group className="freeform-cloud-save" gap="xs" wrap="nowrap">
    <Text className="freeform-cloud-status" role="status" size="xs" c={error ? 'red' : 'dimmed'}>
      {error || (dirty ? $('未保存') : $('已同步'))}
    </Text>
    <Button className="freeform-save-button" size="xs" loading={saving} onClick={() => { void save().catch(reason => console.error('[freeform] 保存失败', reason)) }}>{$('保存到云端')}</Button>
    <Button className="freeform-local-link" size="xs" variant="light" component="a" href={canvasHref()}>{$('本地草稿')}</Button>
  </Group>
}

/** 按服务端组编号聚合；保留列表顺序，不合并同名画布。 */
function groupCanvases(items: CanvasSummary[]) {
  const groups = new Map<string, { id: string; name: string; rows: CanvasSummary[] }>()
  for (const item of items) {
    const name = item.projectGroupName?.trim() || ''
    const id = item.projectGroupId || (name ? 'name:' + name : 'ungrouped')
    let group = groups.get(id)
    if (!group) {
      group = { id, name, rows: [] }
      groups.set(id, group)
    }
    group.rows.push(item)
  }
  return Array.from(groups.values(), group => ({
    ...group,
    label: group.id === 'ungrouped' ? $('未分组') : $('分组：') + (group.name || group.id),
  }))
}

/** 只在本地入口打开云端列表。新建使用空画布，避免隐式上传用户草稿。 */
export function CloudLibrary(): JSX.Element {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [groupName, setGroupName] = useState('')
  const [filter, setFilter] = useState('')
  const [items, setItems] = useState<CanvasSummary[]>()
  const groups = useMemo(() => groupCanvases(items ?? []), [items])
  const selected = groups.find(group => group.id === filter)
  const nameError = Array.from(name.trim()).length > 255 && $('画布名称不能超过 255 个字符')
  const groupError = Array.from(groupName.trim()).length > 100 && $('分组名称不能超过 100 个字符')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setError('')
    setItems(undefined)
    listCanvases(controller.signal).then(list => {
      if (!controller.signal.aborted) setItems(list)
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : $('无法读取画布列表'))
    })
    return () => controller.abort()
  }, [open])

  const update = async (item?: CanvasSummary) => {
    if (busy || (item && !window.confirm($('确认删除画布？') + ' ' + (item.episodeName || item.name) + ' · ' + item.canvasId))) return
    setBusy(true)
    setError('')
    try {
      if (item) {
        await deleteCanvas(item)
        setItems(list => list?.filter(row => row.canvasId !== item.canvasId))
      } else {
        const created = await createCanvas(name.trim(), { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }, groupName.trim())
        window.location.assign(canvasHref(created.canvasId))
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : $('画布请求失败'))
    } finally {
      setBusy(false)
    }
  }
  return <>
    <Button className="freeform-library-open" size="xs" onClick={() => setOpen(true)}>{$('云端画布')}</Button>
    <Modal className="freeform-library" size="lg" title={$('云端画布')} opened={open} onClose={() => !busy && setOpen(false)}>
      <Stack className="freeform-library-list" gap="sm">
        <div className="freeform-library-create">
          <TextInput className="freeform-library-name" value={name} label={$('画布名称')} placeholder={$('画布名称')}
            error={nameError} onChange={event => setName(event.currentTarget.value)} />
          <Autocomplete className="freeform-library-group-name" label={$('分组（选填）')} placeholder={$('输入新组名或选择已有分组')}
            data={Array.from(new Set(groups.map(group => group.name).filter(Boolean)))} comboboxProps={{ withinPortal: false }}
            value={groupName} error={groupError} onChange={setGroupName} />
          <Button className="freeform-library-new" disabled={busy || !name.trim() || !!nameError || !!groupError}
            onClick={() => update()}>{$('新建空白画布')}</Button>
        </div>
        {error && <Alert className="freeform-library-error" color="red">{error}</Alert>}
        {!items && !error && <Loader className="freeform-library-loading" size="sm" />}
        {items?.length === 0 && <Text className="freeform-library-empty" size="sm">{$('暂无云端画布')}</Text>}
        {groups.length > 0 && <NativeSelect className="freeform-library-filter" aria-label={$('筛选分组')}
          value={selected?.id ?? ''} onChange={event => setFilter(event.currentTarget.value)}
          data={[{ value: '', label: $('全部画布') + ' (' + items?.length + ')' },
            ...groups.map(group => ({ value: group.id, label: group.label + ' (' + group.rows.length + ')' }))]} />}
        {(selected ? [selected] : groups).map(group => <section className="freeform-library-section" key={group.id}>
          <Text className="freeform-library-heading" component="h3" fw={600} size="sm">{group.label}</Text>
          {group.rows.map(item => <Group className="freeform-library-row" key={item.canvasId} wrap="nowrap" justify="space-between">
            <div className="freeform-library-info">
              <Text className="freeform-library-link" component="a" c="blue" href={canvasHref(item.canvasId)}>{item.episodeName || item.name}</Text>
              <Text className="freeform-library-id" size="xs" c="dimmed">{$('画布编号：')}{item.canvasId}</Text>
            </div>
            <Button className="freeform-library-delete" size="xs" color="red" variant="subtle" disabled={busy} onClick={() => update(item)}>{$('删除')}</Button>
          </Group>)}
        </section>)}
      </Stack>
    </Modal>
  </>
}
