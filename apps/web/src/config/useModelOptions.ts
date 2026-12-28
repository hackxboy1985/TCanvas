import { useEffect, useState } from 'react'
import { listModelCatalogModels, listModelCatalogVendors, type BillingModelKind, type ModelCatalogModelDto } from '../api/server'
import { getImageModels, getImage2ImageModels, getShotVideoModels, type LensModelOption } from '../api/lens'
import { getDefaultModel } from './models'
import { $ } from '../canvas/i18n'
import { isFreeformCanvasMode } from '../utils/freeformCanvasMode'
import type { ModelOption, ModelOptionPricing, NodeKind } from './models'

export const MODEL_REFRESH_EVENT = 'tapcanvas-models-refresh'

/** 是否 lens 画布模式（URL 带 dramaId） */
export function isLensMode(): boolean {
  if (typeof window === 'undefined') return false
  return Boolean(new URLSearchParams(window.location.search).get('dramaId'))
}

type RefreshDetail = 'openai' | 'anthropic' | 'all' | undefined

const catalogOptionsCache = new Map<string, ModelOption[]>()
const catalogPromiseCache = new Map<string, Promise<ModelOption[]>>()
let enabledVendorKeysCache: Set<string> | null = null
let enabledVendorKeysPromise: Promise<Set<string>> | null = null

const HIDDEN_IMAGE_MODEL_ID_RE = /^(gemini-.*-image(?:-(?:landscape|portrait))?|imagen-.*-(?:landscape|portrait))$/i

function normalizeModelId(value: string): string {
  if (!value) return ''
  return value.startsWith('models/') ? value.slice(7) : value
}

export function filterHiddenOptionsByKind(options: ModelOption[], kind?: NodeKind): ModelOption[] {
  if (kind !== 'image' && kind !== 'imageEdit') return options
  return options.filter((opt) => {
    const normalizedValue = normalizeModelId(opt.value)
    if (!HIDDEN_IMAGE_MODEL_ID_RE.test(normalizedValue)) return true
    const normalizedAlias = normalizeModelId(trimModelIdentifier(opt.modelAlias))
    return Boolean(normalizedAlias && normalizedAlias !== normalizedValue)
  })
}

function invalidateAvailableCache() {
  catalogOptionsCache.clear()
  catalogPromiseCache.clear()
  enabledVendorKeysCache = null
  enabledVendorKeysPromise = null
}

export function notifyModelOptionsRefresh(detail?: RefreshDetail) {
  invalidateAvailableCache()
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent<RefreshDetail>(MODEL_REFRESH_EVENT, { detail }))
  }
}

async function getEnabledVendorKeys(): Promise<Set<string>> {
  if (enabledVendorKeysCache) return enabledVendorKeysCache
  if (!enabledVendorKeysPromise) {
    enabledVendorKeysPromise = (async () => {
      try {
        const vendors = await listModelCatalogVendors()
        const enabled = new Set(
          (Array.isArray(vendors) ? vendors : [])
            .filter((v) => Boolean(v?.enabled))
            .map((v) => String(v?.key || '').trim().toLowerCase())
            .filter(Boolean),
        )
        enabledVendorKeysCache = enabled
        return enabled
      } finally {
        enabledVendorKeysPromise = null
      }
    })()
  }
  return enabledVendorKeysPromise
}

function resolveCatalogKind(kind?: NodeKind): BillingModelKind {
  if (kind === 'image' || kind === 'imageEdit') {
    return 'image'
  }
  if (kind === 'video') {
    return 'video'
  }
  return 'text'
}

function trimModelIdentifier(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function trimVendorIdentifier(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function inferImageModelVendor(value: string | null | undefined): string | null {
  const normalized = trimModelIdentifier(value).toLowerCase()
  if (!normalized) return null
  if (
    normalized.includes('gpt') ||
    normalized.includes('openai') ||
    normalized.includes('dall') ||
    normalized.includes('o3-')
  ) {
    return 'openai'
  }
  if (normalized.includes('qwen')) {
    return 'qwen'
  }
  if (
    normalized.includes('gemini') ||
    normalized.includes('banana') ||
    normalized.includes('imagen')
  ) {
    return 'gemini'
  }
  return null
}

export function findModelOptionByIdentifier(
  options: readonly ModelOption[],
  value: string | null | undefined,
): ModelOption | null {
  const identifier = trimModelIdentifier(value)
  const normalizedIdentifier = normalizeModelId(identifier)
  if (!identifier) return null
  return (
    options.find((option) => {
      const rawValue = trimModelIdentifier(option.value)
      const rawModelKey = trimModelIdentifier(option.modelKey)
      const rawModelAlias = trimModelIdentifier(option.modelAlias)
      const normalizedValue = normalizeModelId(rawValue)
      const normalizedModelKey = normalizeModelId(rawModelKey)
      const normalizedModelAlias = normalizeModelId(rawModelAlias)
      return (
        identifier === rawValue ||
        identifier === rawModelKey ||
        identifier === rawModelAlias ||
        normalizedIdentifier === normalizedValue ||
        normalizedIdentifier === normalizedModelKey ||
        normalizedIdentifier === normalizedModelAlias
      )
    }) || null
  )
}

export function getModelOptionRequestAlias(
  options: readonly ModelOption[],
  value: string | null | undefined,
): string {
  const identifier = trimModelIdentifier(value)
  const matched = findModelOptionByIdentifier(options, identifier)
  const alias = trimModelIdentifier(matched?.modelAlias)
  if (alias) return alias
  const modelKey = trimModelIdentifier(matched?.modelKey)
  if (modelKey) return modelKey
  const fallbackValue = trimModelIdentifier(matched?.value)
  if (fallbackValue) return fallbackValue
  return identifier
}

function toCatalogModelPricing(pricing: ModelCatalogModelDto['pricing']): ModelOptionPricing | undefined {
  if (!pricing) return undefined
  const cost = typeof pricing.cost === 'number' && Number.isFinite(pricing.cost)
    ? Math.max(0, Math.floor(pricing.cost))
    : 0
  const specCosts = Array.isArray(pricing.specCosts)
    ? pricing.specCosts
        .map((spec) => {
          const specKey = typeof spec?.specKey === 'string' ? spec.specKey.trim() : ''
          if (!specKey) return null
          const specCost = typeof spec.cost === 'number' && Number.isFinite(spec.cost)
            ? Math.max(0, Math.floor(spec.cost))
            : 0
          return {
            specKey,
            cost: specCost,
            enabled: typeof spec.enabled === 'boolean' ? spec.enabled : true,
          }
        })
        .filter((spec): spec is ModelOptionPricing['specCosts'][number] => spec !== null)
    : []
  return {
    cost,
    enabled: typeof pricing.enabled === 'boolean' ? pricing.enabled : true,
    specCosts,
  }
}

export function toCatalogModelOptions(items: ModelCatalogModelDto[]): ModelOption[] {
  if (!Array.isArray(items)) return []
  const seen = new Set<string>()
  const out: ModelOption[] = []
  for (const item of items) {
    const alias = typeof item?.modelAlias === 'string' ? item.modelAlias.trim() : ''
    const modelKey = typeof item?.modelKey === 'string' ? item.modelKey.trim() : ''
    const value = modelKey || alias
    if (!value || seen.has(value)) continue
    seen.add(value)
    const labelZh = typeof item?.labelZh === 'string' ? item.labelZh.trim() : ''
    const label = alias || labelZh || value
    const vendor = typeof item?.vendorKey === 'string' ? item.vendorKey : undefined
    out.push({
      value,
      label,
      vendor,
      modelKey: modelKey || value,
      modelAlias: alias || null,
      meta: item?.meta,
      pricing: toCatalogModelPricing(item?.pricing),
    })
  }
  return out
}

export type ResolvedExecutableImageModel = {
  value: string
  vendor: string | null
  didFallback: boolean
  shouldWriteBack: boolean
  reason: 'missing' | 'unavailable' | 'canonicalized' | null
  source: 'requested' | 'default' | 'firstAvailable'
}

function resolveModelOptionVendor(
  option: ModelOption | null,
  explicitVendor: string | null,
  resolvedValue: string,
): string | null {
  const optionVendor = trimVendorIdentifier(option?.vendor)
  if (optionVendor) return optionVendor
  if (explicitVendor) return explicitVendor
  return inferImageModelVendor(resolvedValue)
}

export function resolveExecutableImageModelFromOptions(
  options: readonly ModelOption[],
  params: {
    kind: 'image' | 'imageEdit'
    value: string | null | undefined
    vendor?: string | null | undefined
  },
): ResolvedExecutableImageModel {
  const requestedValue = trimModelIdentifier(params.value)
  const requestedVendor = trimVendorIdentifier(params.vendor)
  const requestedOption = findModelOptionByIdentifier(options, requestedValue)

  if (requestedOption) {
    const resolvedValue = trimModelIdentifier(requestedOption.value)
    const resolvedVendor = resolveModelOptionVendor(requestedOption, requestedVendor || null, resolvedValue)
    const reason =
      requestedValue && requestedValue !== resolvedValue
        ? 'canonicalized'
        : null
    return {
      value: resolvedValue,
      vendor: resolvedVendor,
      didFallback: false,
      shouldWriteBack: reason !== null || requestedVendor !== trimVendorIdentifier(resolvedVendor),
      reason,
      source: 'requested',
    }
  }

  if (options.length === 0) {
    throw new Error($('未找到可用图片模型：请先在系统模型管理中启用 image 模型。'))
  }

  const defaultOption = findModelOptionByIdentifier(options, getDefaultModel(params.kind))
  const fallbackOption = defaultOption || options[0] || null
  const source = defaultOption ? 'default' : 'firstAvailable'
  if (!fallbackOption) {
    throw new Error($('未找到可用图片模型：请先在系统模型管理中启用 image 模型。'))
  }

  const resolvedValue = trimModelIdentifier(fallbackOption.value)
  const resolvedVendor = resolveModelOptionVendor(fallbackOption, null, resolvedValue)
  const reason = requestedValue ? 'unavailable' : 'missing'

  return {
    value: resolvedValue,
    vendor: resolvedVendor,
    didFallback: true,
    shouldWriteBack: true,
    reason,
    source,
  }
}

/** lens 模型条目的质量档位（others.qualities 优先，兼容存量单值 quality；无配置返回空数组） */
export function readLensModelQualities(meta: unknown): string[] {
  if (!meta || typeof meta !== 'object') return []
  const others = (meta as { others?: unknown }).others
  if (!others || typeof others !== 'object') return []
  const record = others as { qualities?: unknown; quality?: unknown }
  if (Array.isArray(record.qualities)) {
    return record.qualities
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter((value) => value.length > 0)
  }
  // 存量数据可能是单值字符串
  if (typeof record.quality === 'string' && record.quality.trim()) {
    return [record.quality.trim()]
  }
  return []
}

/**
 * 读取模型选项的「剧配置默认模型」标记。
 *
 * @param meta 模型选项的 meta（toLensModelOptions 透传后端 isDefault）
 * @returns 该模型是否为剧配置页配置的默认模型
 */
export function readLensModelIsDefault(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object') return false
  return (meta as { isDefault?: unknown }).isDefault === true
}

/** lens 模型条目 → 画布模型选项（value/label 对齐 ModelOption；enabled=false 的条目灰显禁用） */
export function toLensModelOptions(items: LensModelOption[]): ModelOption[] {
  if (!Array.isArray(items)) return []
  const seen = new Set<string>()
  const out: ModelOption[] = []
  for (const item of items) {
    const value = String(item?.value ?? '').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    const label = String(item?.label ?? '').trim() || value
    out.push({
      value,
      label,
      vendor: undefined,
      // 渠道：后端 /api/storyboardTask/submit 提交时必填，直接透传 lens 模型配置
      channel: typeof item.channel === 'string' ? item.channel : undefined,
      // 不设 modelKey：显示优先 label（应用名），任务提交时用 value（应用 ID）
      modelKey: undefined,
      modelAlias: null,
      pricing: typeof item.unitConsume === 'number' ? {
        enabled: true,
        cost: item.unitConsume,
        specCosts: item.unitConsume > 0 ? Object.entries(item.resolutionPrices || {}).filter(([, cost]) => typeof cost === 'number' && Number.isFinite(cost) && cost > 0).map(([resolution, cost]) => ({ specKey: `resolution:${resolution}`, cost, enabled: true })) : [],
      } : undefined,
      // 透传 lens 单次消耗（unitConsume）、模型扩展参数（others，含 qualities 质量档位）
      // 以及模型能力配置（resolutions → 分辨率/尺寸选项）：选择模型后右侧参数跟随变化
      meta: {
        // 剧配置页配置的默认模型标记（后端 isDefault）：节点首次渲染时据此选中默认生视频模型
        isDefault: item?.isDefault === true,
        lensUnitConsume: typeof item?.unitConsume === 'number' ? item.unitConsume : undefined,
        lensCreditPricing: item.creditPricing,
        // 视频分辨率与报价均来自同一模型接口，不能借用生图配置或通用候选。
        // 画幅（sizeOptions）取自模型 others.supportedRatios：剧配置里的 screenRatio（如 21:9）
        // 必须能在该列表内命中，否则会被 pickVideoSizeValue 回退成列表首项。
        videoOptions: {
          resolutionOptions: item.resolutions || [],
          sizeOptions: Array.isArray(item.others?.supportedRatios)
            ? item.others.supportedRatios
                .filter((ratio): ratio is string => typeof ratio === 'string' && ratio.trim().length > 0)
                .map((ratio) => ratio.trim().replace(/\s+/g, ''))
            : [],
        },
        others: item?.others,
        imageOptions: {
          // 画幅只来自该模型的配置；未配置保持空列表，不伪造通用比例。
          aspectRatioOptions: Array.isArray(item.others?.supportedRatios)
            ? item.others.supportedRatios.filter((ratio): ratio is string => typeof ratio === 'string' && ratio.trim().length > 0).map((ratio) => ratio.trim())
            : [],
          ...(Array.isArray(item?.resolutions) && item.resolutions.length > 0
            ? {
                resolutionOptions: item.resolutions,
                // 分辨率必须有对应控件映射；否则尺寸去重后两种菜单都会被隐藏。
                controls: [{ key: 'resolution', label: $('分辨率'), binding: 'resolution', optionSource: 'resolutionOptions' }],
              }
            : {}),
        },
      },
      // enabled 为 buildResult 合并的勾选状态（toModelJson 另有 enable 字段），未勾选灰显
      disabled: item?.enabled === false || item?.enable === false,
    })
  }
  return out
}

/** lens 模式下的模型选项：按节点类型走 lens 现有模型接口（生图 /api/model/image，生视频 /api/model/shot_video） */
async function getLensModelOptions(kind?: NodeKind, includeImage2Image = false): Promise<ModelOption[]> {
  // image / imageEdit 共用同一个 lens 生图模型接口，缓存 key 必须归一，
  // 否则同一份数据会被请求两次（node 各自挂载时各拉一遍）
  const requestKind = kind === 'image' || kind === 'imageEdit' ? 'image' : (kind || 'default')
  const cacheKey = `lens:${requestKind}${includeImage2Image ? ':with-image2image' : ''}`
  const cached = catalogOptionsCache.get(cacheKey)
  if (cached) return cached
  const inflight = catalogPromiseCache.get(cacheKey)
  if (inflight) return inflight
  const promise = (async () => {
    try {
      let rows: LensModelOption[] = []
      if (kind === 'image' || kind === 'imageEdit') {
        // 有上游参考图的自由画布图片节点：后端只接受 IMAGE2IMAGE / IMAGE_UNIVERSAL，
        // 直接用 /api/model/image2image 列表（已含全能生图），不能混入会被拒绝的纯文生图模型。
        rows = includeImage2Image ? await getImage2ImageModels() : await getImageModels()
      } else if (kind === 'video') {
        // lens 画布的生视频即分镜生视频：使用 /api/model/shot_video 接口
        rows = await getShotVideoModels()
      }
      // 其余类型（text 等）在 lens 模式无对应模型列表：返回空，交由上游显式处理
      const normalized = toLensModelOptions(rows)
      catalogOptionsCache.set(cacheKey, normalized)
      return normalized
    } finally {
      catalogPromiseCache.delete(cacheKey)
    }
  })()
  catalogPromiseCache.set(cacheKey, promise)
  return promise
}

async function getCatalogModelOptions(kind?: NodeKind, includeImage2Image = false): Promise<ModelOption[]> {
  // lens 画布模式与自由节点画布：模型列表走 lens 后端接口，不调 tapCanvas 的 model-catalog
  // （自由画布部署在 Lens 同源 /canvas/ 下，没有 Hono model-catalog；文本节点无对应模型返回空列表）
  if (isLensMode() || isFreeformCanvasMode()) return getLensModelOptions(kind, includeImage2Image)
  const catalogKind = resolveCatalogKind(kind)
  const cacheKey = catalogKind
  const cached = catalogOptionsCache.get(cacheKey)
  if (cached) return cached
  const inflight = catalogPromiseCache.get(cacheKey)
  if (inflight) return inflight
  const promise = (async () => {
    try {
      const rows = await listModelCatalogModels({ kind: catalogKind, enabled: true })
      const enabledVendorKeys = await getEnabledVendorKeys()
      const filteredRows = (Array.isArray(rows) ? rows : []).filter((row) => {
        const vendorKey = String(row?.vendorKey || '').trim().toLowerCase()
        if (!vendorKey) return false
        if (!enabledVendorKeys.size) return true
        return enabledVendorKeys.has(vendorKey)
      })
      const normalized = toCatalogModelOptions(filteredRows)
      catalogOptionsCache.set(cacheKey, normalized)
      return normalized
    } finally {
      catalogPromiseCache.delete(cacheKey)
    }
  })()
  catalogPromiseCache.set(cacheKey, promise)
  return promise
}

export async function preloadModelOptions(kind?: NodeKind, includeImage2Image = false): Promise<ModelOption[]> {
  const catalogOptions = await getCatalogModelOptions(kind, includeImage2Image)
  return filterHiddenOptionsByKind(catalogOptions, kind)
}

export async function resolveExecutableImageModel(params: {
  kind: 'image' | 'imageEdit'
  value: string | null | undefined
  vendor?: string | null | undefined
}): Promise<ResolvedExecutableImageModel> {
  const options = await preloadModelOptions(params.kind)
  return resolveExecutableImageModelFromOptions(options, params)
}

/**
 * 预加载 lens 模型选项：由画布入口在挂载时调用，让节点首帧就能拿到模型能力
 * （画幅/分辨率/时长区间），避免先渲染兜底值再被修正。
 *
 * @param kind 节点类型（video / image / imageEdit）；image 与 imageEdit 共用一次请求
 * @returns 模型选项列表（与 useLensModelOptions 同源，共享缓存）
 */
export async function preloadLensModelOptions(kind: 'video' | 'image' | 'imageEdit'): Promise<ModelOption[]> {
  return getLensModelOptions(kind)
}

/**
 * lens 画布专用模型选项：始终走 lens 模型接口（生图 /api/model/image、生视频 /api/model/shot_video），
 * 不依赖 URL 是否带 dramaId 判断模式。
 *
 * <p>画布内的 lens 节点（分镜节点等）只存在于 lens 画布，模型能力（画幅/分辨率/时长区间）
 * 必须来自 lens 模型配置；用 {@link useModelOptions} 一旦模式判断不准就会拿到 catalog 数据，
 * 导致画幅/分辨率缺失并静默退回兜底值。因此这里显式指定数据源。</p>
 *
 * @param kind 节点类型（video / image / imageEdit）
 * @returns lens 模型选项列表
 */
export function useLensModelOptions(kind: 'video' | 'image' | 'imageEdit'): ModelOption[] {
  const [options, setOptions] = useState<ModelOption[]>([])
  const [refreshSeq, setRefreshSeq] = useState(0)

  useEffect(() => {
    let canceled = false
    ;(async () => {
      try {
        const lensOptions = await getLensModelOptions(kind)
        if (!canceled) setOptions(lensOptions)
      } catch {
        if (!canceled) setOptions([])
      }
    })()
    return () => {
      canceled = true
    }
  }, [kind, refreshSeq])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handler = () => setRefreshSeq((prev) => prev + 1)
    window.addEventListener(MODEL_REFRESH_EVENT, handler)
    return () => window.removeEventListener(MODEL_REFRESH_EVENT, handler)
  }, [])

  return options
}

export function useModelOptions(kind?: NodeKind, includeImage2Image = false): ModelOption[] {
  const [options, setOptions] = useState<ModelOption[]>([])
  const [refreshSeq, setRefreshSeq] = useState(0)

  useEffect(() => {
    setOptions([])
  }, [kind])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handler = () => setRefreshSeq((prev) => prev + 1)
    window.addEventListener(MODEL_REFRESH_EVENT, handler)
    return () => window.removeEventListener(MODEL_REFRESH_EVENT, handler)
  }, [])

  useEffect(() => {
    let canceled = false
    ;(async () => {
      try {
        const catalogOptions = await preloadModelOptions(kind, includeImage2Image)
        if (!canceled) setOptions(catalogOptions)
      } catch {
        if (!canceled) setOptions([])
      }
    })()

    return () => {
      canceled = true
    }
  }, [kind, includeImage2Image, refreshSeq])

  return options
}
