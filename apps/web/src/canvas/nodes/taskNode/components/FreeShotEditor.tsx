import React from 'react'
import { Button, Group, Select, Switch, Text } from '@mantine/core'
import { $ } from '../../../i18n'
import { toast } from '../../../../ui/toast'
import { saveFreeShot } from '../../../../runner/freeformVideoRunner'
import type { ModelOption } from '../../../../config/models'
import { ShotPromptEditor, shotPromptForModel, type LensShotRef } from '../../LensShotNode'
import { resolveFreeformVideo } from '../freeformVideo'
import type { OrderedUpstreamReferenceItem } from '../upstreamReferences'

type ShotProps = {
  video: ReturnType<typeof resolveFreeformVideo>
  update: (patch: Record<string, unknown>) => void
}

/** 自由画布只把已连资产交给分镜编辑器，不请求剧集或分镜板接口。 */
export function FreeShotPrompt({ video, items, prompt, script, disabled, onChange, update }: ShotProps & {
  items: OrderedUpstreamReferenceItem[]; prompt: string; script: string; disabled: boolean
  onChange: (value: string) => void
}) {
  const [promptMode, setPromptMode] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const refs = React.useMemo<LensShotRef[]>(() => items.map(item => ({
    id: item.sourceNodeId, category: item.roleName ? 1 : item.assetCategory ?? 3,
    name: item.roleName || item.label, imgUrl: item.previewUrl,
  })), [items])
  const save = async () => {
    setSaving(true)
    try {
      await saveFreeShot()
      toast($('分镜已保存到云端'), 'success')
    } catch (error) {
      toast(error instanceof Error ? error.message : $('保存分镜失败'), 'error')
    } finally { setSaving(false) }
  }
  return <div className="tc-free-shot-editor nodrag nopan nowheel">
    <Group className="tc-free-shot-heading" justify="space-between" align="center" mb={6} mt={10} gap={8}>
      <Group className="tc-free-shot-duration" gap={8} wrap="nowrap">
        <Text className="tc-free-shot-label" size="sm" fw={600}>{promptMode ? $('分镜提示词') : $('分镜剧本')}</Text>
        <Select className="tc-free-shot-seconds" size="xs" w={78} aria-label={$('生成时长')} placeholder={$('时长')}
          data={video?.durations ?? []} value={video?.params.duration ? String(video.params.duration) : null}
          disabled={disabled || !video} allowDeselect={false}
          onChange={value => { if (video && value) update({ ...video.params, duration: Number(value) }) }} />
      </Group>
      <Group className="lens-shot-prompt-header-actions" gap={8} wrap="nowrap">
        <Button className="lens-shot-save-storyboard" size="xs" variant="outline" disabled={disabled} loading={saving} onClick={save}>{$('保存分镜')}</Button>
        <Switch className="lens-shot-prompt-mode-switch" size="xs" label={$('提示词')} checked={promptMode}
          onChange={event => setPromptMode(event.currentTarget.checked)} />
      </Group>
    </Group>
    <div className="tc-free-shot-text" ref={element => { if (element) element.inert = disabled }}>
      <ShotPromptEditor key={String(promptMode)} mode={promptMode ? 'prompt' : 'script'} refs={refs}
        value={promptMode ? prompt : script} onChange={value => {
          if (disabled) return
          if (promptMode) onChange(shotPromptForModel(value))
          else update({ storyboardShotPrompt: value })
        }} />
    </div>
  </div>
}

/** 使用项目分镜相同的控件顺序，时长只在提示词标题旁展示。 */
export function FreeShotFooter({ video, models, busy, readOnly, update, onRun }: ShotProps & {
  models: readonly ModelOption[]; busy: boolean; readOnly: boolean; onRun: () => void
}) {
  const disabled = busy || readOnly
  return <Group className="tc-task-node__toolbar-controls--footer tc-task-node__toolbar-controls--media-footer tc-free-shot-footer"
    gap={8} wrap="nowrap" align="center">
    <Select className="tc-free-shot-model" size="xs" searchable flex={1} miw={0} disabled={disabled} allowDeselect={false}
      data={models.map(({ value, label, disabled }) => ({ value, label, disabled }))}
      value={video?.model.value ?? null} placeholder={$('选择生视频模型')} aria-label={$('选择生视频模型')}
      onChange={videoAppId => {
        if (!videoAppId) return
        const selected = resolveFreeformVideo(models, { ...video?.params, videoAppId })
        if (selected) update(selected.params)
      }} />
    <Select className="tc-free-shot-ratio" size="xs" w={92} aria-label={$('画幅')} allowDeselect={false}
      disabled={disabled || !video} data={video?.ratios ?? []} value={video?.params.ratio ?? null}
      onChange={ratio => { if (video && ratio) update({ ...video.params, ratio }) }} />
    <Select className="tc-free-shot-resolution" size="xs" w={92} aria-label={$('分辨率')} allowDeselect={false}
      disabled={disabled || !video} data={video?.resolutions ?? []} value={video?.params.resolution ?? null}
      onChange={resolution => { if (video && resolution) update({ ...video.params, resolution }) }} />
    <Text className="tc-free-shot-credits" size="xs" fw={600} style={{ whiteSpace: 'nowrap', padding: '3px 9px', borderRadius: 999, background: 'rgba(127,127,127,0.12)' }}>
      {video?.credits == null ? $('积分未配置') : String(video.credits) + $(' 积分')}
    </Text>
    <Button className="tc-free-shot-generate" size="xs" loading={busy} disabled={disabled || !video} onClick={onRun}>{$('生成')}</Button>
  </Group>
}
