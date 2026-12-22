import { describe, expect, it, vi } from 'vitest'
import { preloadModelOptions, preloadLensModelOptions, toLensModelOptions } from '../../src/config/useModelOptions'
import { freeformVideoControls, resolveFreeformVideo } from '../../src/canvas/nodes/taskNode/freeformVideo'

const others = { minDuration: 3, maxDuration: 8, supportedRatios: ['9:16', '16:9'] }
const rows = [
  { value: '12', label: '默认视频模型', isDefault: true },
  { value: '123', label: '已存视频模型', others, resolutions: ['480p', '720p'],
    creditPricing: { cost: 2, perSecond: true, resolutionPrices: { '720p': 5 } } },
]
const models = toLensModelOptions(rows)
const data = { videoAppId: 123, videoModel: '12', duration: 5, ratio: '16:9', resolution: '720P', shotIndex: 2, canvasNodeAssetId: 9 }

describe('自由画布分镜视频', () => {
  it('与分镜共用 shot_video 目录和缓存，目录 value 匹配应用 ID 而非旧厂商字段', async () => {
    window.history.replaceState(null, '', '/canvas/?free=1')
    const fetch = vi.fn(async () => new Response(JSON.stringify({ code: 200, data: rows })))
    vi.stubGlobal('fetch', fetch)
    try {
      const catalog = await preloadModelOptions('video')
      expect(await preloadLensModelOptions('video')).toEqual(catalog)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch.mock.calls[0]?.[0]).toBe('/api/model/shot_video')
      expect(resolveFreeformVideo(catalog, data)?.model.label).toBe('已存视频模型')
    } finally {
      vi.unstubAllGlobals()
      window.history.replaceState(null, '', '/')
    }
  })
  it('按模型显示时长，修改后同步参数与分辨率报价', () => {
    const video = resolveFreeformVideo(models, data)!
    expect(video.credits).toBe(25)
    expect(video.durations.map(item => item.value)).toEqual(['3', '4', '5', '6', '7', '8'])
    const save = vi.fn()
    const controls = freeformVideoControls(video, save)
    controls.find(item => item.binding === 'durationSeconds')!.onChange('7')
    expect(save).toHaveBeenCalledWith({ videoAppId: '123', duration: 7, ratio: '16:9', resolution: '720p' })
    expect(resolveFreeformVideo(models, save.mock.calls[0][0])?.credits).toBe(35)
    controls.find(item => item.binding === 'resolution')!.onChange('480p')
    expect(resolveFreeformVideo(models, save.mock.calls[1][0])?.credits).toBe(10)
  })
  it('仅未选模型时取目录默认，已下架 ID 不静默替换，切换后收敛超界参数', () => {
    expect(resolveFreeformVideo(models, {})?.params.videoAppId).toBe('12')
    expect(resolveFreeformVideo(models, { videoAppId: 345 })).toBeNull()
    expect(resolveFreeformVideo(models, { videoAppId: '123', duration: 30 })?.params).toEqual({
      videoAppId: '123', duration: 8, ratio: '9:16', resolution: '480p',
    })
  })
})
