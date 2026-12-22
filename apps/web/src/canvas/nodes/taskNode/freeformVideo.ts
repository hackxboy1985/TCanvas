import type { ModelOption } from '../../../config/models'
import { readLensModelIsDefault } from '../../../config/useModelOptions'
import { resolveModelGenerationCredits } from '../../../config/modelPricing'
import { $ } from '../../i18n'
import {
  buildDurationOptions, clampDuration, convergeToOptions, resolveModelAspectOptions,
  resolveModelDurationRange, resolveModelResolutionOptions,
} from '../../utils/lensShotModelParams'

/** 自由画布与后台分镜共用这四个字段，不写入通用厂商别名或生图参数。 */
export type FreeformVideoParams = {
  videoAppId: string
  duration: number | null
  ratio: string
  resolution: string
}

/** 目录 value 即应用 ID。已保存的模型下架时必须重新选择，不能静默换模型。 */
export function resolveFreeformVideo(models: readonly ModelOption[], data: Record<string, unknown>) {
  const saved = String(data.videoAppId ?? '').trim()
  const model = saved ? models.find(item => item.value === saved && !item.disabled)
    : models.find(item => !item.disabled && readLensModelIsDefault(item.meta)) ?? models.find(item => !item.disabled)
  if (!model) return null
  const { min, max } = resolveModelDurationRange(model.meta)
  const ratios = resolveModelAspectOptions(model.meta)
  const resolutions = resolveModelResolutionOptions(model.meta)
  const seconds = Number(data.duration)
  const resolution = String(data.resolution ?? '').trim().toLowerCase()
  const params: FreeformVideoParams = {
    videoAppId: model.value,
    duration: clampDuration(Number.isFinite(seconds) && seconds > 0 ? seconds : null, min, max),
    ratio: convergeToOptions(String(data.ratio ?? '').trim(), ratios)!,
    resolution: convergeToOptions(resolutions.find(item => item.toLowerCase() === resolution) ?? null, resolutions)!,
  }
  const credits = resolveModelGenerationCredits({
    kind: 'video', modelOption: model, specValues: { resolution: params.resolution }, durationSeconds: params.duration,
  })
  return { model, params, credits, durations: buildDurationOptions(min, max), ratios, resolutions }
}

/** 两种工具栏共用同一组参数，点击后将所见值原子写回节点。 */
export function freeformVideoControls(video: NonNullable<ReturnType<typeof resolveFreeformVideo>>,
  save: (params: FreeformVideoParams) => void) {
  const { params, durations, ratios, resolutions } = video
  const option = (value: string) => ({ value, label: value })
  return [
    { key: 'duration', binding: 'durationSeconds' as const, title: $('时长'),
      summary: params.duration ? params.duration + 's' : $('时长'), options: durations,
      onChange: (value: string) => save({ ...params, duration: Number(value) }) },
    { key: 'size', binding: 'size' as const, title: $('画幅'), summary: params.ratio, options: ratios.map(option),
      onChange: (ratio: string) => save({ ...params, ratio }) },
    { key: 'resolution', binding: 'resolution' as const, title: $('分辨率'), summary: params.resolution,
      options: resolutions.map(option), onChange: (resolution: string) => save({ ...params, resolution }) },
  ]
}
