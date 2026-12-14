/**
 * Lens 分镜视频节点（参考生视频）
 *
 * <p>视觉与交互复用画布视频节点（TaskNode 的 video 类型）：
 * <ol>
 *   <li>视频区复用视频节点同款视觉：标题行（剪辑 / 查看历史）+ 抽帧预览（公共组件 VideoFramePreview）+ 播放器；</li>
 *   <li>顶部保留分镜号「分镜N」+ 时长、右侧状态圆点（生成中呼吸态）；</li>
 *   <li>选中后底部工具栏保持分镜视频节点原有布局（上游参考 + 分镜提示词 + 模型/画幅/分辨率/积分/生成）；</li>
 *   <li>视频节点底部的「智能提示词」迁移到本节点工具栏。</li>
 * </ol>
 *
 * <p>与 tapCanvas 现有 storyboard 节点（分镜图生视频）区分：本节点是「参考图 + 提示词生视频」，
 * 现有 storyboard 节点保留不动。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import { Handle, Position, NodeToolbar, useReactFlow, useStore, type Node, type NodeProps } from '@xyflow/react'
import { ActionIcon, Button, Group, Select, Switch, Text, Tooltip, Menu } from '@mantine/core'
import {
  IconBrain,
  IconClock,
  IconListSearch,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlus,
  IconScissors,
  IconX,
} from '@tabler/icons-react'
import { useRFStore } from '../../canvas/store'
import { getNodeAbsRect } from '../utils/nodeBounds'
import { focusNodeInViewport } from '../utils/nodeFocus'
import { useMantineColorScheme } from '@mantine/core'
import { hasExplicitBoundary, PromptReferenceEditor, readPromptDOM, type PromptReference, type PromptReferenceEditorHandle } from './taskNode/components/PromptReferenceEditor'
import { toOssResponsiveUrl } from '../utils/ossResponsive'
import { LensReferencePicker } from '../components/LensReferencePicker'
import { connectShotReferences, disconnectShotReference, referenceFromNode, referenceKey, ReferenceCategory } from './lensShotReferences'
import { useUIStore } from '../../ui/uiStore'
import { collectOrderedUpstreamReferenceItems, pickPrimaryImageFromNode } from './taskNode/upstreamReferences'
import { VideoFramePreview } from './taskNode/components/VideoFramePreview'
import { GenerationOverlay } from './taskNode/components/GenerationOverlay'
import { collectUpstreamVideoTextContext } from './taskNode/videoPromptGeneration'
import {
  findModelOptionByIdentifier,
  getModelOptionRequestAlias,
  readLensModelIsDefault,
  useLensModelOptions,
} from '../../config/useModelOptions'
import type { ModelOption } from '../../config/models'
import { resolveModelGenerationCredits } from '../../config/modelPricing'
import { useCanvasRenderContext } from '../CanvasRenderContext'
import { editStoryboard, clearStoryboardSpeaker, submitShotVideo, editReference, listStoryboards, type LensAssetEnriched } from '../../api/lens'
import { runPublicTask } from '../../api/server'
import { extractTextFromTaskResult, genTaskNodeId } from './taskNodeHelpers'
import { getAuthToken } from '../../auth/store'
import { toast } from '../../ui/toast'
import {
  buildDurationOptions,
  clampDuration,
  convergeToOptions,
  resolveModelAspectOptions,
  resolveModelDurationRange,
  resolveModelResolutionOptions,
} from '../utils/lensShotModelParams'
import { $, $t } from '../i18n'
import { useCanvasLanguage } from '../i18n/useCanvasLanguage'

/** 上游参考卡片底部名称最多显示的字数，超出部分直接截断并补一个「.」 */
const REF_NAME_MAX_CHARS = 5

/** 上游参考卡片（缩略图 / 添加按钮）的边长，单位 px */
const REF_CARD_SIZE = 64

/**
 * 「智能提示词」是否开放。
 *
 * <p>该功能依赖 TapCanvas 原生接口（runPublicTask → API_BASE/public/tasks），
 * lens 部署下没有对应后端，点击必然失败；先关闭入口，点击只提示「待开放」。</p>
 */
const SMART_PROMPT_AVAILABLE: boolean = false

/** 分镜引用（底部引用行）：场景/道具/角色/站位 */
export interface LensShotRef {
  /** 1=角色 2=场景 3=道具 4=站位 */
  category: number
  id: string
  /** 完整显示名：子角色为「方怡静（连衣裙）」，子场景为「街道（夜晚）」 */
  name: string
  imgUrl?: string
  /**
   * 基础名，仅角色使用：主角色即自身名称，子角色取父角色名。
   *
   * 写入 lens 的 speakerName 必须是基础名（与分镜板 toggleSpeaker 一致），
   * 不能用带造型后缀的完整名。缺失时回退到 name。
   */
  baseName?: string
  /** 是否说话者（speakerName 匹配） */
  isSpeaker?: boolean
  /** 父级资产ID（子角色/子场景才有）：用于角标区分「子角色」「子场景」 */
  parentId?: string
  /** 子造型名/子场景名（如「连衣裙」「夜晚」）：参考卡片顶部展示，主身份为空 */
  variantName?: string
  /** 是否包含真人（0=无人，1=有真人）：仅场景和道具使用，用于控制生成时是否同步真人风格 */
  hasHuman?: number
}

/**
 * 引用角标文案：子角色/子场景按 parentId 区分，主资产仍显示角色/场景。
 *
 * @param ref 分镜引用（只需 category 与 parentId）
 * @returns 角标中文文案
 */
export function refBadgeLabel(ref: { category: number; parentId?: string }): string {
  if (ref.category === 1) return ref.parentId ? $('子角色') : $('角色')
  if (ref.category === 2) return ref.parentId ? $('子场景') : $('场景')
  if (ref.category === 3) return $('道具')
  if (ref.category === 4) return $('站位参考')
  return $('引用')
}

/** 分镜节点数据 */
export interface LensShotNodeData extends Record<string, unknown> {
  label?: string
  storyboardOrder?: number
  timeOfDay?: string
  /** 分镜时长（秒） */
  time?: number
  scriptContent?: string
  selectedImageUrl?: string
  /** 0=图 1=视频 */
  selectFileType?: number
  /** 0未生成 1生成中 2成功 3失败 4智能分析中 */
  videoStatus?: number
  /** 0未分析 1分析中 2成功 3失败 */
  analyzeState?: number
  /** 0未处理 1生成中 2成功 3失败 */
  lineArtStatus?: number
  /** 说话者（逗号分隔的角色名） */
  speakerName?: string
  /** 该分镜引用的资产（场景/道具/角色/站位） */
  refs?: LensShotRef[]
  /** 是否展示底部引用行（画布顶部开关控制） */
  showRefs?: boolean
  /**
   * 生视频模型应用ID（节点级覆盖）。
   *
   * <p>用户在下拉里手动选择后写入；存在时优先于剧配置 autoGenerateModel。
   * 为空表示未手动切换过，继续跟随剧配置。</p>
   */
  model?: string
  entityId?: string
  sourceProjectId?: string
}

/** lens 分镜节点的 React Flow 节点类型（Node<data, type>） */
export type LensShotNodeType = Node<LensShotNodeData, 'lensShot'>

/** 状态常量（对齐 lens SceneShotCard） */
const VIDEO_STATUS_IDLE = 0
const VIDEO_STATUS_GENERATING = 1
const VIDEO_STATUS_SUCCESS = 2
const VIDEO_STATUS_ANALYZING = 4
const SHOT_STATUS_POLL_INTERVAL_MS = 15_000
const SHOT_STATUS_POLL_MAX_INTERVAL_MS = 60_000

/** 状态点和流光覆盖层共用生成中判断。 */
function isShotGenerating(status?: number): boolean {
  return status === VIDEO_STATUS_GENERATING || status === VIDEO_STATUS_ANALYZING
}
type ShotStatusSubscriber = { storyboardId: string; onTerminal: (status: number) => void }
type ShotStatusPoll = {
  subscribers: Map<string, ShotStatusSubscriber>
  timer?: number
  inFlight: boolean
  delay: number
}

const shotStatusPolls = new Map<string, ShotStatusPoll>()

/** 同一剧集的生成中分镜共用一次状态查询，最后一个订阅退出后清理。 */
export function subscribeShotStatus(
  dramaId: string, episodeNum: number, nodeId: string, storyboardId: string, onTerminal: (status: number) => void,
): () => void {
  const key = JSON.stringify([dramaId, episodeNum])
  const subscriberKey = JSON.stringify([nodeId, storyboardId])
  let existing = shotStatusPolls.get(key)
  if (!existing) {
    existing = { subscribers: new Map(), inFlight: false, delay: SHOT_STATUS_POLL_INTERVAL_MS }
    shotStatusPolls.set(key, existing)
  }
  const poll = existing
  const subscriber = { storyboardId, onTerminal }
  poll.subscribers.set(subscriberKey, subscriber)

  const disposeIfEmpty = () => {
    if (poll.subscribers.size) return
    window.clearTimeout(poll.timer)
    poll.timer = undefined
    // 保留在途请求，避免退订后立即重订时发出第二次请求。
    if (!poll.inFlight) shotStatusPolls.delete(key)
  }

  const check = async () => {
    poll.timer = undefined
    poll.inFlight = true
    const pending = [...poll.subscribers]
    let retry = false
    try {
      const shots = await listStoryboards(dramaId, episodeNum)
      const byId = new Map(shots.map(shot => [String(shot.id), shot]))
      for (const [subscriberId, current] of pending) {
        if (poll.subscribers.get(subscriberId) !== current) continue
        const shot = byId.get(current.storyboardId)
        if (!shot) {
          retry = true
          continue
        }
        const status = shot.videoStatus ?? VIDEO_STATUS_IDLE
        if (isShotGenerating(status)) continue
        poll.subscribers.delete(subscriberId)
        current.onTerminal(status)
      }
    } catch {
      retry = true
    } finally {
      poll.inFlight = false
      poll.delay = retry ? Math.min(poll.delay * 2, SHOT_STATUS_POLL_MAX_INTERVAL_MS) : SHOT_STATUS_POLL_INTERVAL_MS
      if (poll.subscribers.size) poll.timer = window.setTimeout(check, poll.delay)
      else disposeIfEmpty()
    }
  }
  if (poll.timer === undefined && !poll.inFlight) poll.timer = window.setTimeout(check, poll.delay)
  return () => {
    if (poll.subscribers.get(subscriberKey) !== subscriber) return
    poll.subscribers.delete(subscriberKey)
    disposeIfEmpty()
  }
}

const ANALYZE_STATE_PROCESSING = 1
const ANALYZE_STATE_FAILED = 3
const LINE_ART_STATUS_PROCESSING = 1
const LINE_ART_STATUS_FAILED = 3

/** 秒数格式化：小于 60 秒显示 8s，超过 1 分钟显示 1分12s */
function formatSeconds(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return $t('{{v1}}分{{v2}}s', { v1: m, v2: s % 60 })
}

/** 引用类别顺序：场景、道具、角色、站位 */
const REF_ORDER: Record<number, number> = { 2: 0, 3: 1, 1: 2, 4: 3 }
const REF_LABEL: Record<number, string> = { 1: $('角色'), 2: $('场景'), 3: $('道具'), 4: $('站位参考') }

/** OSS 缩略图：小图展示追加 x-oss-process 缩放参数（与 lens 前端口径一致，避免拉原图） */
function ossThumb(url: string | undefined, width = 100): string {
  if (!url) return ''
  if (url.startsWith('data:') || url.startsWith('blob:')) return url
  if (url.includes('x-oss-process')) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}x-oss-process=image/resize,w_${width}`
}
/** 状态圆点（对齐 lens 分镜板：淡黄呼吸=生成中、绿点=成功、红点=失败、呼吸光圈=分析/线稿中） */
function StatusDot({ data }: { data: LensShotNodeData }): JSX.Element {
  const videoStatus = data.videoStatus ?? 0
  const analyzeState = data.analyzeState ?? 0
  const lineArtStatus = data.lineArtStatus ?? 0

  const generating = isShotGenerating(videoStatus)
  const success = videoStatus === VIDEO_STATUS_SUCCESS
  const failed = videoStatus === 3

  if (generating) {
    return (
      <span className="lens-shot-status-dot lens-shot-status-dot--generating" title={$("生成中")} />
    )
  }
  if (failed) {
    return <span className="lens-shot-status-dot lens-shot-status-dot--failed" title={$("失败")} />
  }
  if (success) {
    return (
      <span className="lens-shot-status-dot lens-shot-status-dot--success" title={$("成功")}>
        {analyzeState === ANALYZE_STATE_PROCESSING && <i className="lens-shot-status-ring lens-shot-status-ring--analyze" />}
        {lineArtStatus === LINE_ART_STATUS_PROCESSING && <i className="lens-shot-status-ring lens-shot-status-ring--lineart" />}
        {(analyzeState === ANALYZE_STATE_FAILED || lineArtStatus === LINE_ART_STATUS_FAILED) && <i className="lens-shot-status-ring lens-shot-status-ring--failed" />}
      </span>
    )
  }
  return <span className="lens-shot-status-dot lens-shot-status-dot--idle" title={$("未生成")} />
}

/**
 * 由资产快照构造分镜引用。
 *
 * 快照里的 characterName/imgName 已由后端拼好子角色「方怡静（连衣裙）」、
 * 子场景「街道（夜晚）」等完整名称，这里直接作为 name 展示；
 * 说话者必须使用基础名，与分镜板 toggleSpeaker 写入的口径一致。
 *
 * @param assets 分镜引用资产快照
 * @param shotId 分镜ID（只保留 refId 匹配该分镜的资产）
 * @param speakerList 当前说话者基础名列表
 * @returns 分镜引用列表
 */
/** 子造型名后缀：完整名「方怡静（连衣裙）」末尾的括号内容 */
const REF_VARIANT_SUFFIX = /[（(]\s*([^（）()]*?)\s*[）)]\s*$/

/**
 * 拆分引用资产的「主角色名」与「子造型名」。
 *
 * <p><b>为什么分别存</b>：底部参考卡片要求「顶部子造型名、底部主角色名」，
 * 不能靠正则去反向拆完整名（主名或造型名自身含括号时会拆错）。
 * 主名取后端 parentId + 基础名口径，子造型名取快照 cloneName/variantName；
 * 快照没给造型名时，才用完整名末尾的括号内容兜底。
 *
 * @param fullName 完整显示名（子角色「方怡静（连衣裙）」/ 主角色「方怡静」）
 * @param parentId 父级资产ID（子角色/子场景才有）
 * @param variantName 快照里的造型名（子角色 cloneName / 子场景 variantName）
 * @returns 主角色名与子造型名（主身份时子造型名为空串）
 */
export function splitRefNames(fullName: string, parentId?: string, variantName?: string): { baseName: string; variantName: string } {
  const name = String(fullName || '').trim()
  const variant = String(variantName || '').trim()
  if (!parentId) return { baseName: name, variantName: '' }
  // 有明确造型名时，从完整名里剥掉末尾的「（造型名）」得到主角色名
  const wrapped = '（' + variant + '）'
  if (variant && name.endsWith(wrapped)) {
    return { baseName: name.slice(0, name.length - wrapped.length).trim(), variantName: variant }
  }
  const matched = name.match(REF_VARIANT_SUFFIX)
  if (matched && matched[1]) {
    return { baseName: name.slice(0, matched.index ?? 0).trim(), variantName: variant || matched[1] }
  }
  return { baseName: name, variantName: variant }
}

export function buildShotRefsFromAssets(
  assets: LensAssetEnriched[],
  shotId: string,
  speakerList: string[],
): LensShotRef[] {
  return assets
    .filter((asset) => String(asset.refId) === String(shotId))
    .map((asset) => {
      const displayName = asset.characterName || asset.imgName || ''
      const parentId = asset.parentId ? String(asset.parentId) : ''
      // 角色取 cloneName 作造型名，场景取 variantName（后端快照字段口径不同）
      const variantName = String((asset.assetCategory === 1 ? asset.cloneName : asset.variantName) || '').trim()
      // 拆出主名与子造型名：主身份的子造型名必为空串
      const { baseName: roleBaseName, variantName: refVariantName } = splitRefNames(displayName, parentId, variantName)
      return {
        category: asset.assetCategory ?? 0,
        id: String(asset.roleId || asset.assetId || ''),
        name: displayName,
        imgUrl: asset.threeImg || asset.roleImg || asset.imgUrl || '',
        ...(roleBaseName ? { baseName: roleBaseName } : null),
        ...(refVariantName ? { variantName: refVariantName } : null),
        // 子角色/子场景角标需要 parentId 区分（refBadgeLabel 按它判断是否子资产）
        ...(parentId ? { parentId } : null),
        // 是否含真人（lens_asset_image.has_human，由 assetsByEpisode 下发）：
        // 场景/道具据此显示「无人/有真人」，提交生视频时转成 needsSync
        ...(typeof asset.hasHuman === 'number' ? { hasHuman: asset.hasHuman } : null),
        isSpeaker: asset.assetCategory === 1 && Boolean(roleBaseName) && speakerList.includes(roleBaseName),
      }
    })
}

/**
 * 说话者计数的默认上限。
 *
 * <p>与分镜板 toggleSpeaker 的默认口径一致（模型配置 maxAudios 缺省为 3）；
 * 后端按 maxAudioNum 只取前 N 个说话者音色，超出部分会被静默丢弃。
 */
const DEFAULT_MAX_SPEAKERS = 3

/**
 * 说话者切换：点击角色引用上的说话图标，切换 speakerName 并写回 lens。
 *
 * <p><b>写入口径必须是完整角色名</b>（子角色为「方怡静（白色连衣裙）」）：
 * 后端 VideoMakerAgent.extractSpeakerAudioUrls 拿 speakerName 去和分镜角色
 * characterName 精确比对来定位音色，只写基础名会让子角色匹配不到、丢音色。
 *
 * @param nodeId 分镜节点ID
 * @param data 分镜节点数据
 * @param ref 被点击的角色引用（需 category=1）
 * @returns 结果提示文案（直接展示到工具栏状态区）
 */
function toggleSpeaker(nodeId: string, data: LensShotNodeData, ref: LensShotRef): string {
  const store = useRFStore.getState()
  const dramaId = String(data.sourceProjectId || '')
  const shotId = String(data.entityId || '')
  if (!shotId) return $('缺少分镜身份，无法设置说话者')

  // 说话者身份统一用完整名（含子造型），与分镜板、后端音色匹配口径一致
  const roleName = String(ref.name || '').trim()
  if (!roleName) return $('角色名称缺失，无法设置说话者')
  const wasSpeaker = String(data.speakerName || '').split(',').map((s) => s.trim()).includes(roleName)
  const next = getNextSpeakerList(data.speakerName, roleName)
  if (!next) return $t('最多只允许{{v1}}个不同说话者', { v1: DEFAULT_MAX_SPEAKERS })
  const nextSpeakerName = next.join(',')

  // 更新节点显示（乐观更新）
  updateSpeakerState(nodeId, data, nextSpeakerName)

  // 写回 lens（与 lens 分镜板 toggleSpeaker 一致：有说话者走 edit，清空走 clearSpeakerName）
  if (next.length > 0) {
    editStoryboard({ id: shotId, dramaId, speakerName: nextSpeakerName }).catch(() => undefined)
  } else {
    clearStoryboardSpeaker(shotId, dramaId).catch(() => undefined)
  }
  return wasSpeaker ? $t('已取消说话者：{{v1}}', { v1: roleName }) : $t('已设为说话者：{{v1}}', { v1: roleName })
}

/**
 * 计算切换后的说话者列表。
 *
 * @param speakerName 当前 speakerName（逗号分隔的完整角色名）
 * @param roleName 本次点击的角色完整名
 * @returns 下一版说话者列表；已达上限且需要新增时返回 null
 */
function getNextSpeakerList(speakerName: unknown, roleName: string): string[] | null {
  const current = String(speakerName || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (current.includes(roleName)) return current.filter((s) => s !== roleName)
  if (current.length >= DEFAULT_MAX_SPEAKERS) return null
  return [...current, roleName]
}

/**
 * 把最新说话者列表同步到节点数据：speakerName + 每个角色引用的 isSpeaker。
 *
 * @param nodeId 分镜节点ID
 * @param data 分镜节点数据
 * @param nextSpeakerName 逗号分隔的完整角色名
 */
function updateSpeakerState(nodeId: string, data: LensShotNodeData, nextSpeakerName: string): void {
  const names = nextSpeakerName.split(',').map((s) => s.trim()).filter(Boolean)
  useRFStore.getState().updateNodeData(nodeId, {
    speakerName: nextSpeakerName || undefined,
    refs: Array.isArray(data.refs)
      ? data.refs.map((r) => (r.category === 1 ? { ...r, isSpeaker: names.includes(String(r.name || '').trim()) } : r))
      : [],
  })
}

/**
 * 解析分镜节点当前应使用的生视频模型。
 *
 * <p>优先级：节点已存 data.model（用户手动切换）> 剧配置 autoGenerateModel >
 * 接口默认(isDefault) > 列表首项。用户清空下拉后没有 data.model 可用，
 * 同样走本函数回填剧配置/默认值，保证下拉不会停在空白。</p>
 *
 * @param models 生视频模型选项（来自 /api/model/shot_video）
 * @param savedValue 节点已存的模型值（data.model，已 trim）
 * @param configValue 剧配置 autoGenerateModel（已 trim）
 * @returns 命中的模型 value；模型列表为空时返回 null。
 *          列表非空但全部禁用时仍按首项兜底（与历史兜底口径一致），避免下拉没有任何选中值
 */
function resolveShotModelValue(
  models: readonly ModelOption[],
  savedValue: string,
  configValue: string,
): string | null {
  if (models.length === 0) return null
  // 1) 节点已存值：用户手动切换过的模型是节点级覆盖，优先级最高
  const savedMatched = savedValue ? findModelOptionByIdentifier(models, savedValue) : null
  if (savedMatched && !savedMatched.disabled) return savedMatched.value
  // 2) 剧配置指定的模型（未手动切换过的节点继续跟随剧配置）
  const configMatched = configValue ? findModelOptionByIdentifier(models, configValue) : null
  if (configMatched && !configMatched.disabled) return configMatched.value
  // 3) 接口默认 / 首项（首项不额外过滤 disabled：列表全禁用时仍给出值，保持与历史兜底口径一致）
  const configuredDefault = models.find((option) => readLensModelIsDefault(option.meta) && !option.disabled)
  const fallback = configuredDefault || models[0]
  return fallback ? fallback.value : null
}

/** 当前画布资产是提示词的文本候选，不进入分镜业务引用。 */
export function collectShotPromptAssets(nodes: readonly Node[], dramaId?: string): LensShotRef[] {
  const assets = new Map<string, LensShotRef>()
  for (const node of nodes) {
    if (dramaId !== undefined && String(node.data.sourceProjectId || '') !== dramaId) continue
    const category = Number(node.data.assetCategory)
    if (category !== ReferenceCategory.Role && category !== ReferenceCategory.Scene && category !== ReferenceCategory.Prop) continue
    if (String(node.data.source || '').trim() !== 'lens_projection') continue
    const id = String(node.data.entityId ?? '').trim()
    const name = String(node.data.label ?? '').trim()
    if (!id || !name) continue
    const parentId = String(node.data.parentEntityId ?? '').trim() || undefined
    const variant = String(node.data.variantName || node.data.cloneName || node.data.childName || '').trim()
    const { baseName, variantName } = splitRefNames(name, parentId, variant)
    const asset = {
      id, category, name, parentId, baseName, variantName,
      imgUrl: pickPrimaryImageFromNode(node),
    }
    const key = referenceKey(asset)
    if (!assets.get(key)?.imgUrl) assets.set(key, asset)
  }
  // 资产库补建节点也可能只带基础名称，候选统一使用完整子资产名。
  return Array.from(assets.values(), (asset) => {
    if (!asset.parentId || !asset.variantName) return asset
    const parent = assets.get(referenceKey({ ...asset, id: asset.parentId }))
    const baseName = parent?.name || asset.baseName
    const hasSuffix = splitRefNames(asset.name, asset.parentId, asset.variantName).baseName !== asset.name
    return hasSuffix ? asset : { ...asset, name: `${baseName}（${asset.variantName}）`, baseName }
  })
}
/** 会话内标记携带身份，离开编辑会话前转换为已有的 @完整名称。 */
const SHOT_ASSET_TOKEN = /@\[lens-asset:([123]):([^:\]\s]+):([^\]\s]+)\]/g
function shotAssetToken(ref: LensShotRef): string {
  return `@[lens-asset:${ref.category}:${encodeURIComponent(ref.id)}:${encodeURIComponent(ref.name)}]`
}

/** 仅从明确选择的会话标记中提取仍存在于当前剧画布的业务身份。 */
export function collectConfirmedShotPromptRefs(value: string, nodes: readonly Node[], dramaId: string): LensShotRef[] {
  const assets = collectShotPromptAssets(nodes, dramaId)
  const byId = new Map(assets.map(asset => [referenceKey(asset), asset]))
  const confirmed = new Map<string, LensShotRef>()
  if (value.replace(SHOT_ASSET_TOKEN, '').includes('@[lens-asset:')) throw new Error($('提示词资产标记无效'))
  for (const [, category, encodedId, encodedName] of value.matchAll(SHOT_ASSET_TOKEN)) {
    let id: string
    let name: string
    try {
      id = decodeURIComponent(encodedId)
      name = decodeURIComponent(encodedName)
    } catch { throw new Error($('提示词资产标记无效')) }
    const key = category + ':' + id
    const asset = byId.get(key)
    if (!asset) throw new Error($('提示词资产已离开当前画布：') + name)
    if (!asset.imgUrl) throw new Error($('提示词资产尚无参考图片：') + name)
    confirmed.set(key, asset)
  }
  return [...confirmed.values()]
}

/** 保存与模型提交共用转换，并保留 JSON 字符串内名称的转义。 */
export function shotPromptForModel(value: string): string {
  const json = /^[\s]*[\[{]/.test(value)
  let cursor = 0
  let inString = false
  let escaped = false
  return value.replace(SHOT_ASSET_TOKEN, (token: string, _category: string, _id: string, name: string, offset: number) => {
    for (; json && cursor < offset; cursor++) {
      if (escaped) escaped = false
      else if (inString && value[cursor] === '\\') escaped = true
      else if (value[cursor] === '"') inString = !inString
    }
    cursor = offset + token.length
    try {
      const text = `@${decodeURIComponent(name)}`
      return inString ? JSON.stringify(text).slice(1, -1) : text
    } catch { return '@' }
  }).replace(/@\[lens-asset:[^\]\s"]*\]?/g, '@')
}

/** 定位光标前的 @ 查询，仅替换触发符和已输入的查询文本。 */
function readShotMention(value: string, caret: number) {
  const match = /@([^\s@[\]，。！？、；;:：!?"'\]}>）)]*)$/.exec(value.slice(0, caret))
  return match ? { start: match.index, end: caret, query: match[1].toLowerCase() } : null
}

/** 将原子标签的 DOM 范围换算成序列化偏移，排除标签内已有的 @。 */
function readLiveShotMention(value: string, caret: number, root: HTMLElement | null) {
  const selection = window.getSelection()
  if (!root || !selection?.isCollapsed || !root.contains(selection.anchorNode)) return null
  const mention = readShotMention(value, caret)
  if (!mention) return null
  const range = document.createRange()
  range.selectNodeContents(root)
  for (const chip of root.querySelectorAll<HTMLElement>('[data-prompt-token]')) {
    range.setEndBefore(chip)
    const start = readPromptDOM(range.cloneContents()).length
    const end = start + readPromptDOM(chip).length
    if (mention.start >= start && mention.start < end) return null
  }
  return mention
}



/** 可读 @名称和 JSON 转义形式共用同一份完整名称索引，按业务身份去重。 */
function indexShotPromptNames(refs: readonly LensShotRef[]) {
  const index = new Map<string, Map<string, LensShotRef>>()
  for (const ref of refs) {
    if (!ref.name) continue
    const token = '@' + ref.name
    for (const literal of new Set([token, JSON.stringify(token).slice(1, -1)])) {
      const identities = index.get(literal) ?? new Map<string, LensShotRef>()
      const key = referenceKey(ref)
      if (!identities.get(key)?.imgUrl) identities.set(key, ref)
      index.set(literal, identities)
    }
  }
  return index
}

/** 仅取正文中的身份 token 或唯一的显式 @名称，裸名只用于编辑器展示。 */
export function collectExplicitShotPromptKeys(value: string, refs: readonly LensShotRef[] = [], assets: readonly LensShotRef[] = []) {
  const keys = new Set<string>()
  const text = value.replace(SHOT_ASSET_TOKEN, (token: string, category: string, id: string, name: string) => {
    try {
      decodeURIComponent(name)
      keys.add(category + ':' + decodeURIComponent(id))
    } catch { /* 无效标记由保存校验拒绝，不进入基线。 */ }
    return ' '.repeat(token.length)
  })
  const names = [...indexShotPromptNames([...refs, ...assets])].sort(([a], [b]) => b.length - a.length)
  if (names.length === 0) return keys
  for (let start = text.indexOf('@'); start !== -1; start = text.indexOf('@', start + 1)) {
    const entry = names.find(([token]) => text.startsWith(token, start))
    if (!entry) continue
    const [token, identities] = entry
    if (!hasExplicitBoundary(text, start + token.length, token)) continue
    if (identities.size === 1) for (const key of identities.keys()) keys.add(key)
    start += token.length - 1
  }
  return keys
}

/** 保存前捕获分镜身份；切换剧集后不对同节点 ID 的新分镜执行旧操作。 */
function getScopedShot(nodeId: string, dramaId: string, storyboardId: string) {
  return useRFStore.getState().nodes.find(node => node.id === nodeId &&
    String(node.data.sourceProjectId) === dramaId && String(node.data.entityId) === storyboardId)
}

/** 只跟踪正文明确引用，关联失败时保留未处理的身份供同一会话重试。 */
export async function saveShotPromptReferences(
  nodeId: string, dramaId: string, storyboardId: string, value: string,
  seenKeys: Set<string>, saveBody: () => Promise<unknown>,
): Promise<boolean> {
  const target = getScopedShot(nodeId, dramaId, storyboardId)
  if (!target) return false
  const { nodes } = useRFStore.getState()
  const refs = Array.isArray(target.data.refs) ? target.data.refs as LensShotRef[] : []
  const assets = collectConfirmedShotPromptRefs(value, nodes, dramaId)
  const currentKeys = collectExplicitShotPromptKeys(value, refs, collectShotPromptAssets(nodes, dramaId))
  for (const key of currentKeys) seenKeys.add(key)
  const removedKeys = new Set([...seenKeys].filter(key => !currentKeys.has(key)))
  if (assets.length) await connectShotReferences(nodeId, assets)
  if (!getScopedShot(nodeId, dramaId, storyboardId)) return false
  await saveBody()
  for (const key of removedKeys) {
    const latest = getScopedShot(nodeId, dramaId, storyboardId)
    if (!latest) return false
    const ref = (latest.data.refs as LensShotRef[] | undefined)?.find(item => referenceKey(item) === key)
    if (ref) await disconnectShotReference(nodeId, ref)
    seenKeys.delete(key)
  }
  return Boolean(getScopedShot(nodeId, dramaId, storyboardId))
}

/** 业务引用保留裸名别名，显式引用按实际名称及资产身份恢复。 */
function buildShotPromptReferences(value: string, refs: readonly LensShotRef[], assets: readonly LensShotRef[]): PromptReference[] {
  const byId = new Map<string, LensShotRef>()
  for (const ref of [...refs, ...assets]) {
    const key = referenceKey(ref)
    if (!byId.get(key)?.imgUrl) byId.set(key, ref)
  }
  const business = refs.filter(ref => ref.name).map(ref => ({
    token: `@${ref.name}`, displayToken: ref.name, matchTokens: [ref.name, ref.baseName || ''].filter(Boolean),
    label: ref.name, imageUrl: ref.imgUrl,
  }))
  const explicit: PromptReference[] = []
  for (const [token, category, id, name] of value.matchAll(SHOT_ASSET_TOKEN)) {
    try {
      const ref = byId.get(`${category}:${decodeURIComponent(id)}`)
      explicit.push({ token, label: ref?.name || decodeURIComponent(name), imageUrl: ref?.imgUrl })
    } catch { /* 非法编码按普通正文处理。 */ }
  }
  for (const [token, identities] of indexShotPromptNames([...refs, ...assets])) {
    if (!value.includes(token)) continue
    const ref = identities.values().next().value
    if (ref) explicit.push({ token, label: ref.name, imageUrl: ref.imgUrl, unresolved: identities.size > 1 })
  }
  return [...explicit, ...business]
}

interface ShotPromptEditorProps {
  mode: 'prompt' | 'script'
  value: string
  refs: readonly LensShotRef[]
  onChange: (value: string) => void
  dramaId?: string
}

/** 用原有提示词编辑器渲染原子标签，候选期间保留输入中的临时 DOM。 */
export function ShotPromptEditor({ mode, value, refs, onChange, dramaId }: ShotPromptEditorProps): JSX.Element {
  const editor = useRef<PromptReferenceEditorHandle>(null)
  const list = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLDivElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const readAssets = () => collectShotPromptAssets(useRFStore.getState().nodes, dramaId)
  const [assets, setAssets] = useState(() => mode === 'prompt' ? readAssets() : [])
  const [mention, setMention] = useState<ReturnType<typeof readShotMention>>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const references = useMemo(() => buildShotPromptReferences(value, refs, assets), [value, refs, assets])
  const frozen = useRef({ value, references })
  // 查询前缀可能恰好是一个完整的资产名，等退出候选态再交给编辑器进行原子化。
  const editorProps = mention ? frozen.current : { value, references }
  useLayoutEffect(() => {
    if (!mention) frozen.current = { value, references }
    if (pendingCaret.current !== null) {
      editor.current?.setSelectionRange(pendingCaret.current, pendingCaret.current)
      pendingCaret.current = null
    }
  }, [mention, value, references])

  const candidates = useMemo(() => mention ? assets.filter(ref =>
    [ref.name, ref.baseName, ref.variantName].some(name => name?.toLowerCase().includes(mention.query)),
  ) : [], [assets, mention])

  useEffect(() => {
    list.current?.children[activeIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, candidates])

  const choose = (candidate: LensShotRef) => {
    const input = editor.current
    const selection = window.getSelection()
    const caret = input?.selectionStart
    const current = input?.value
    // 验证实时光标和查询，禁止在旧选区写入。
    if (!mention || !selection?.isCollapsed || caret !== mention.end || current === undefined ||
        readLiveShotMention(current, caret, composer.current?.querySelector('.lens-shot-prompt-editor') ?? null)?.start !== mention.start || current !== value) {
      setMention(null)
      return
    }
    const latest = readAssets()
    const asset = latest.find(ref => referenceKey(ref) === referenceKey(candidate))
    setMention(null)
    setAssets(latest)
    if (!asset) return
    const token = `${shotAssetToken(asset)} `
    pendingCaret.current = mention.start + token.length
    onChange(current.slice(0, mention.start) + token + current.slice(caret))
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!mention || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const { key } = event
    if (key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMention(null)
    } else if (candidates.length && (key === 'ArrowUp' || key === 'ArrowDown' || key === 'Enter')) {
      event.preventDefault()
      event.stopPropagation()
      if (key === 'Enter') choose(candidates[activeIndex])
      else setActiveIndex(index => (index + (key === 'ArrowDown' ? 1 : -1) + candidates.length) % candidates.length)
    } else if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End') {
      setMention(null)
    }
  }

  /** 会话标记可用于编辑器序列化，但复制和剪切输出可读正文。 */
  const handleClipboard = (event: ClipboardEvent<HTMLDivElement>) => {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (!event.currentTarget.contains(range.commonAncestorContainer)) return
    const text = readPromptDOM(range.cloneContents())
    if (!text.includes('@[lens-asset:')) return
    event.preventDefault()
    event.stopPropagation()
    event.clipboardData.setData('text/plain', shotPromptForModel(text))
    if (event.type === 'cut' && document.execCommand('delete') && editor.current) {
      setMention(null)
      onChange(editor.current.value)
    }
  }

  return (
    <div ref={composer} className="lens-shot-prompt-composer" style={{ position: 'relative', zIndex: mention ? 4 : undefined }} onCopyCapture={handleClipboard} onCutCapture={handleClipboard}>
      <PromptReferenceEditor
        ref={editor}
        {...editorProps}
        protectExplicitMentions
        className="lens-shot-prompt-editor"
        minRows={7}
        maxRows={7}
        onChange={({ currentTarget }) => {
          const next = currentTarget.value
          if (mode === 'prompt') {
            const root = composer.current?.querySelector<HTMLElement>('.lens-shot-prompt-editor') ?? null
            const nextMention = readLiveShotMention(next, currentTarget.selectionStart, root)
            if (nextMention && !mention) setAssets(readAssets())
            setMention(nextMention)
            setActiveIndex(0)
          }
          onChange(next)
        }}
        onClick={() => setMention(null)}
        onKeyDown={handleKeyDown}
        onBlur={() => setMention(null)}
        placeholder={mode === 'prompt' ? $('分镜提示词（生视频用，可为 JSON）') : $('分镜剧本（含动作与对白）')}
      />
      {mention && (
        <div
          ref={list}
          className="lens-shot-prompt-mentions nodrag nopan nowheel"
          role="listbox"
          aria-label={$('画布资产候选')}
          style={{ position: 'absolute', zIndex: 5, insetInlineStart: 0, bottom: '100%', width: 'min(320px, 100%)', maxHeight: 220,
            overflowY: 'auto', background: 'var(--mantine-color-body)', border: '1px solid var(--mantine-color-default-border)', boxShadow: 'var(--mantine-shadow-md)', borderRadius: 'var(--mantine-radius-md)', padding: 4 }}
        >
          {candidates.map((candidate, index) => (
            <button
              key={referenceKey(candidate)}
              className="lens-shot-prompt-mention"
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={index === activeIndex}
              onMouseDown={event => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => choose(candidate)}
              style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 32, padding: '4px 8px',
                border: 0, color: 'var(--mantine-color-text)', textAlign: 'start', cursor: 'pointer',
                background: index === activeIndex ? 'var(--mantine-primary-color-light)' : 'transparent' }}
            >
              {candidate.imgUrl && <img className="lens-shot-prompt-mention-image" src={toOssResponsiveUrl(candidate.imgUrl, 48)} alt="" loading="lazy" width={24} height={24} style={{ objectFit: 'cover' }} />}
              <span className="lens-shot-prompt-mention-name" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{candidate.name}</span>
              <span className="lens-shot-prompt-mention-category">{refBadgeLabel(candidate)}</span>
            </button>
          ))}
          {!candidates.length && <div className="lens-shot-prompt-mention-empty" style={{ padding: 8 }}>{$('无匹配的画布资产')}</div>}
        </div>
      )}
    </div>
  )
}

function ScopedLensShotNode(props: NodeProps<LensShotNodeType>): JSX.Element {
  return <LensShotNode key={JSON.stringify([props.id, props.data.sourceProjectId, props.data.entityId])} {...props} />
}

function LensShotNode({ id, data, selected }: NodeProps<LensShotNodeType>): JSX.Element {
  // 订阅画布语言：本组件被 memo 缓存，分镜标题/按钮/提示词区等渲染期 $() 文案需自行订阅才能即时切换
  const language = useCanvasLanguage()
  // 任务结果抽屉的入口回调（由 LensCanvasApp 注入；未注入则不显示按钮）
  const { onOpenTaskResult, editingNodeId, marqueeSelecting } = useCanvasRenderContext()
  const { colorScheme } = useMantineColorScheme()
  const isDark = colorScheme === 'dark'
  const rf = useReactFlow()
  // 订阅 edges：连线增减时重新收集上游站位参考图；nodes 用 getState 读取，避免拖动节点时全量重渲染
  const storeEdges = useRFStore((state) => state.edges)
  /**
   * 画布连线进来的参考图（已按业务引用去重）。
   *
   * <p>从资产库/画布添加参考会同时写业务关系（data.refs）和画布连线，两边指向同一张图，
   * 直接合并会把同一张图提交两次。这里按图片 URL 与「分类+资产ID」去重，只保留业务关系里没有的连线图。</p>
   *
   * <p>提交生成任务复用这份列表：保证「上游参考区显示几张，实际提交就是几张」。</p>
   */
  const upstreamExtraRefs = useMemo(() => {
    if (!storeEdges.length) return []
    const { nodes, edges } = useRFStore.getState()
    const businessRefs = (Array.isArray(data.refs) ? data.refs : []) as LensShotRef[]
    const businessRefUrls = new Set(businessRefs.map((ref) => String(ref.imgUrl || '').trim()).filter(Boolean))
    const businessRefKeys = new Set(businessRefs.map((ref) => ref.category + ':' + String(ref.id || '').trim()))
    const nodeById = new Map(nodes.map((node) => [node.id, node] as const))
    const seenUrls = new Set<string>()
    return collectOrderedUpstreamReferenceItems(nodes, edges, id).filter((item) => {
      const url = String(item.previewUrl || '').trim()
      if (!url || seenUrls.has(url)) return false
      // 同一张图既有业务关系又有连线：以业务关系为准
      if (businessRefUrls.has(url)) return false
      const sourceNode = nodeById.get(item.sourceNodeId)
      const category = Number(sourceNode?.data?.assetCategory)
      const entityId = String(sourceNode?.data?.entityId || '').trim()
      // 连线源节点就是业务引用指向的资产：同样视为重复
      if (category > 0 && entityId && businessRefKeys.has(category + ':' + entityId)) return false
      seenUrls.add(url)
      return true
    })
  }, [id, storeEdges, data.refs])

  /** 上游参考区展示的连线来源：只展示站位参考图（业务引用里没有的那部分） */
  const upstreamStagingRefs = useMemo(
    () => upstreamExtraRefs.filter((item) => item.isStagingReference),
    [upstreamExtraRefs],
  )
  const [assetPickerOpened, setAssetPickerOpened] = useState(false)
  const openCanvasPicker = useCallback(() => {
    const store = useRFStore.getState()
    useUIStore.getState().openCanvasReferencePicker({ targetNodeId: id,
      blockedSourceNodeIds: store.edges.filter((edge) => edge.target === id).map((edge) => edge.source),
      onSelect: async (sourceId) => {
        const source = useRFStore.getState().nodes.find((node) => node.id === sourceId)
        if (!source) throw new Error($('参考节点已不存在'))
        await connectShotReferences(id, [referenceFromNode(source)], sourceId)
      },
      // 选择模式里点已关联的资产 = 取消该参考（不关闭选择模式）
      onRemove: async (sourceId) => {
        const source = useRFStore.getState().nodes.find((node) => node.id === sourceId)
        if (!source) throw new Error($('参考节点已不存在'))
        const asset = referenceFromNode(source)
        const current = (useRFStore.getState().nodes.find((node) => node.id === id)?.data.refs ?? []) as LensShotRef[]
        const ref = current.find((item) => referenceKey(item) === referenceKey(asset))
        if (!ref) return
        await disconnectShotReference(id, ref)
      },
    })
  }, [id])
  useEffect(() => () => {
    if (useUIStore.getState().canvasReferencePicker?.targetNodeId === id) useUIStore.getState().closeCanvasReferencePicker()
  }, [id])
  // 自绘视频控制（去掉原生 controls，避免双击原生全屏；双击节点=放大到该节点）
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [isPlaying, setIsPlaying] = useState<boolean>(false)
  const [currentSec, setCurrentSec] = useState<number>(0)
  const [durationSec, setDurationSec] = useState<number>(0)
  const showRefs = Boolean(data.showRefs)
  const hasResult = Boolean(data.selectedImageUrl && String(data.selectedImageUrl).trim())
  // 分镜时长（秒）：优先 lens 分镜 time 字段，有视频时用视频实际时长
  const [mediaSeconds, setMediaSeconds] = useState<number | null>(typeof data.time === 'number' && data.time > 0 ? data.time : null)
  // 分镜节点只存在于 lens 画布：显式走 /api/model/shot_video，不依赖 URL 判断模式
  // （模型能力 supportedRatios / resolutions 决定画幅与分辨率选项，取错数据源会静默回退兜底值）
  const models = useLensModelOptions('video')
  // 剧配置：画幅/分辨率/时长以它为准；模型仅在节点未手动选择（data.model 为空）时作为默认来源
  const lensProjectConfig = useUIStore((state) => state.lensProjectConfig)
  // 编辑区草稿（选中展开时显示，保存时写回节点 + 同步分镜板）
  const [scriptDraft, setScriptDraft] = useState<string>(String(data.scriptContent ?? ''))
  const [timeDraft, setTimeDraft] = useState<string>(String(data.timeOfDay ?? ''))
  // 模型：节点已存 data.model（用户手动切换）优先，其次剧配置 autoGenerateModel，最后由接口默认/首项兜底（见下方 effect）
  const [modelValue, setModelValue] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<string>('')
  const [submitting, setSubmitting] = useState(false)
  const submissionLock = useRef(false)
  const submissionScope = useRef(0)
  const unsubscribeStatus = useRef<(() => void) | null>(null)
  const generating = isShotGenerating(data.videoStatus)
  const savingPrompt = useRef(false)
  // 编辑模式：prompt=分镜提示词（默认展示），script=分镜剧本
  const [promptMode, setPromptMode] = useState<'script' | 'prompt'>('prompt')
  const [promptDraft, setPromptDraft] = useState<string>(String(data.prompt ?? ''))
  const seenPromptKeys = useRef(new Set<string>())
  const latestDraft = useRef({ promptDraft, scriptDraft, timeDraft })
  latestDraft.current = { promptDraft, scriptDraft, timeDraft }
  // 智能提示词生成中（能力迁移自视频节点底部的智能提示词按钮）
  const [smartPromptLoading, setSmartPromptLoading] = useState<boolean>(false)
  // 画幅 / 分辨率：剧配置 screenRatio / resolution 优先，其次节点已存值，最后按模型能力收敛
  const [aspectValue, setAspectValue] = useState<string>(String(data.aspectRatio ?? ''))
  const [resolutionValue, setResolutionValue] = useState<string>(String(data.resolution ?? ''))
  const selectedModel = models.find((m) => m.value === modelValue)
  // 生成时长 / 画幅 / 分辨率：全部随所选模型的能力配置联动（解析逻辑见 lensShotModelParams）
  const [durationValue, setDurationValue] = useState<number | null>(
    typeof data.time === 'number' && data.time > 0 ? Math.trunc(data.time) : null,
  )
  const { min: minDuration, max: maxDuration } = resolveModelDurationRange(selectedModel?.meta)
  const durationOptions = useMemo(() => buildDurationOptions(minDuration, maxDuration), [minDuration, maxDuration])
  const aspectOptions = useMemo(() => resolveModelAspectOptions(selectedModel?.meta), [selectedModel])
  const resolutionOptions = useMemo(() => resolveModelResolutionOptions(selectedModel?.meta), [selectedModel])
  // 剧配置指定的画幅/分辨率（配置页与模型能力同源，正常情况下必然命中模型选项）
  const configAspect = typeof lensProjectConfig?.screenRatio === 'string'
    ? lensProjectConfig.screenRatio.trim().replace(/\s+/g, '')
    : ''
  const configResolution = typeof lensProjectConfig?.resolution === 'string'
    ? lensProjectConfig.resolution.trim()
    : ''
  // 与提交使用相同的生成时长，报价来自后端计费器；不把价格保存到 flow。
  const consumePoints = useMemo(() => selectedModel
    ? resolveModelGenerationCredits({
        kind: 'video',
        modelOption: selectedModel,
        specValues: { resolution: resolutionValue },
        durationSeconds: clampDuration(durationValue, minDuration, maxDuration),
      })
    : null, [selectedModel, resolutionValue, durationValue, minDuration, maxDuration])
  // 时长优先级：分镜已存秒数（lens_storyboard.time）> 剧配置 maxVideoDuration（最大视频时长，仅作默认值）> 模型区间收敛
  // 剧配置是「最大时长」上限，不能覆盖用户给单个分镜单独设置的秒数，否则保存成功、重新打开又被重置
  useEffect(() => {
    const savedDuration = typeof data.time === 'number' && data.time > 0 ? Math.trunc(data.time) : null
    const configDuration = lensProjectConfig?.maxVideoDuration
    const configNext = typeof configDuration === 'number' && configDuration > 0 ? configDuration : null
    setDurationValue((prev) => clampDuration(savedDuration ?? prev ?? configNext, minDuration, maxDuration))
  }, [minDuration, maxDuration, lensProjectConfig, data.time])

  // 换模型后若当前画幅/分辨率不在该模型支持范围内，收敛到该模型允许的值
  // （避免下发模型不支持的画幅/分辨率，被渠道直接拒绝或按默认值静默改写）
  // 依赖里同时带上节点持久化值：切集/刷新后 data.aspectRatio 变化时重新按当前模型收敛
  // 画幅/分辨率优先级：剧配置 > 节点已存值 > 模型允许的首项
  // 剧配置有值时直接采用（已补入选项列表），不再经过「不在列表就换成首项」的回退
  useEffect(() => {
    if (aspectOptions.length === 0) return
    const persisted = typeof data.aspectRatio === 'string' && data.aspectRatio ? data.aspectRatio : null
    setAspectValue((prev) => convergeToOptions(configAspect || persisted || prev, aspectOptions) ?? prev)
  }, [configAspect, aspectOptions, data.aspectRatio])
  useEffect(() => {
    if (resolutionOptions.length === 0) return
    const persisted = typeof data.resolution === 'string' && data.resolution ? data.resolution : null
    setResolutionValue((prev) => convergeToOptions(configResolution || persisted || prev, resolutionOptions) ?? prev)
  }, [configResolution, resolutionOptions, data.resolution])

  // 异常自检：仅当「剧配置缺失」或「最终选中值与剧配置不一致」时告警，正常情况不输出。
  // 检查的是 state 最终值而非中间值，可区分「模型列表未加载完的瞬时兜底」与「真的没生效」。
  useEffect(() => {
    if (aspectOptions.length === 0 || resolutionOptions.length === 0) return
    if (!lensProjectConfig) {
      console.warn('[LensShotNode] 剧配置为空', { id })
      return
    }
    if (configAspect && aspectValue !== configAspect) {
      console.warn('[LensShotNode] 画幅最终值未生效', {
        id, configAspect, aspectValue, aspectOptions,
      })
    }
    if (configResolution && resolutionValue !== configResolution) {
      console.warn('[LensShotNode] 分辨率最终值未生效', {
        id, configResolution, resolutionValue, resolutionOptions,
      })
    }
  }, [id, lensProjectConfig, configAspect, configResolution, aspectValue, resolutionValue, aspectOptions, resolutionOptions])

  // 模型选择优先级：节点已存 data.model（用户手动切换）> 剧配置 autoGenerateModel > 接口默认(isDefault) > 列表首项
  // 只有「用户手动切换过」的节点才用 data.model 覆盖剧配置；data.model 为空的节点仍跟随剧配置，
  // 保证改剧配置对未手动切换的节点继续生效。解析逻辑统一由 resolveShotModelValue 提供。
  // 依赖里刻意不含 modelValue：否则用户切换 → setModelValue → 本 effect 重跑 → 又把剧配置值写回，表现为自动回弹。
  const configModel = lensProjectConfig?.autoGenerateModel
  const configModelValue = configModel === undefined || configModel === null ? '' : String(configModel).trim()
  useEffect(() => {
    const savedValue = typeof data.model === 'string' ? data.model.trim() : ''
    const nextValue = resolveShotModelValue(models, savedValue, configModelValue)
    if (!nextValue) return
    setModelValue((prev) => (prev === nextValue ? prev : nextValue))
  }, [models, configModelValue, data.model])

  /**
   * 切换生视频模型：更新本地显示状态，并写回节点 data.model 做节点级覆盖。
   *
   * <p>data.model 会随 flow 持久化（LensCanvasApp 的投影字段白名单保留 model），
   * 刷新/重开画布后仍是用户选择；清空下拉（next 为空）时把 data.model 置空，
   * 回退为跟随剧配置 autoGenerateModel。</p>
   *
   * @param next 选中的模型应用ID；null/空字符串表示清空选择
   */
  const handleModelChange = useCallback((next: string | null) => {
    const nextModel = next || null
    if (!nextModel) {
      // 清空即回退剧配置/默认值：从未手动选过的节点 data.model 本来就是 undefined，
      // 再写 undefined 不会改变依赖 → 上面的初始化 effect 不会重跑，
      // 因此必须在这里同步回填，否则下拉停在空白、生成被「请先选择生视频模型」拦住。
      setModelValue(resolveShotModelValue(models, '', configModelValue))
      useRFStore.getState().updateNodeData(id, { model: undefined })
      return
    }
    setModelValue(nextModel)
    useRFStore.getState().updateNodeData(id, { model: nextModel })
  }, [id, models, configModelValue])

  // 媒体实际宽高比（用于节点高度随视频比例：宽度恒 384 填满，高度按比例）
  const [mediaAspect, setMediaAspect] = useState<number | null>(null)

  // 换媒体时重置比例与时长，等新图/视频加载后重新计算
  useEffect(() => {
    setMediaAspect(null)
    setMediaSeconds(typeof data.time === 'number' && data.time > 0 ? data.time : null)
  }, [data.selectedImageUrl, data.time])

  // 节点数据变化时回填编辑草稿（如切集/刷新后）
  // 注意：画幅/分辨率/时长不在此回填 —— 它们必须跟随所选模型的可用范围（见上方收敛 effect），
  // 若在这里按 data.* 覆盖，会在切模型时把已收敛到模型范围内的值又改回越界值。
  useEffect(() => {
    setScriptDraft(String(data.scriptContent ?? ''))
    setTimeDraft(String(data.timeOfDay ?? ''))
    const prompt = String(data.prompt ?? '')
    setPromptDraft(previous => shotPromptForModel(previous) === prompt ? previous : prompt)
  }, [data.scriptContent, data.timeOfDay, data.prompt])

  /** 聚焦或播放当前视频时，暂停同一画布的其他视频，保留其播放进度。 */
  const pauseOtherVideos = useCallback(() => {
    const current = videoRef.current
    const canvas = current?.closest('.react-flow')
    if (!current || !canvas) return
    canvas.querySelectorAll<HTMLVideoElement>('video').forEach((video) => {
      if (video !== current && !video.paused) video.pause()
    })
  }, [])

  /** 播放当前视频，播放失败时保留真实状态并显示原因。 */
  const playCurrentVideo = useCallback(() => {
    const video = videoRef.current
    if (!video || !video.paused) return
    void video.play().catch((error: unknown) => {
      setIsPlaying(!video.paused)
      setSaveState($t('视频播放失败：{{v1}}', { v1: error instanceof Error ? error.message : String(error) }))
    })
  }, [])

  /** 双击聚焦并播放当前视频，不进入浏览器全屏。 */
  const zoomToSelf = useCallback((e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault()
      e.stopPropagation()
    }
    pauseOtherVideos()
    playCurrentVideo()
    const node = rf.getNode(id)
    if (!node) return
    // 分镜组内节点的 position 是相对组坐标：统一走 focusNodeInViewport（优先用真实 DOM 矩形），
    // 取不到 DOM 时回退到父链累加。
    const storeNodes = useRFStore.getState().nodes
    const byId = new Map(storeNodes.map((n) => [n.id, n] as const))
    focusNodeInViewport(rf, id, e, () => getNodeAbsRect(node, byId))
  }, [rf, id, pauseOtherVideos, playCurrentVideo])

  /** 播放/暂停切换 */
  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) { playCurrentVideo() } else { v.pause(); setIsPlaying(false) }
  }, [playCurrentVideo])

  /** 秒数格式化（控制条时间） */
  const formatClock = useCallback((sec: number): string => {
    const s = Math.max(0, Math.floor(sec))
    const m = Math.floor(s / 60)
    return `${m}:` + String(s % 60).padStart(2, '0')
  }, [])

  // 重开时只把已关联且确实出现在保存正文中的身份纳入基线。
  useLayoutEffect(() => {
    const dramaId = String(data.sourceProjectId ?? '')
    if (!dramaId) return
    const assets = collectShotPromptAssets(useRFStore.getState().nodes, dramaId)
    const keys = collectExplicitShotPromptKeys(String(data.prompt ?? ''), data.refs, assets)
    for (const ref of data.refs ?? []) {
      const key = referenceKey(ref)
      if (keys.has(key)) seenPromptKeys.current.add(key)
    }
  }, [data.prompt, data.refs, data.sourceProjectId])

  const changePromptDraft = (value: string) => {
    // 输入中的 @ 查询只是临时文字，候选确认后才有会话 token。
    for (const key of collectExplicitShotPromptKeys(value)) seenPromptKeys.current.add(key)
    setPromptDraft(value)
  }

  // 引用行：按 场景→道具→角色→站位 排序。
  const refs = (Array.isArray(data.refs) ? [...data.refs] : []).sort(
    (a, b) => (REF_ORDER[a.category] ?? 9) - (REF_ORDER[b.category] ?? 9),
  )

  /**
   * 「上游参考」实际展示的引用列表。
   *
   * <p>= 业务引用（data.refs）+ 画布连线的站位参考图。后者用 id 前缀 upstream: 标记，
   * 删除时删的是画布连线而不是业务关系；其余渲染逻辑与业务引用完全一致。</p>
   *
   * <p>必须定义在 refs 之后：refs 是 const，提前引用会触发 TDZ（Cannot access before initialization）。</p>
   */
  const displayRefs = useMemo<LensShotRef[]>(() => {
    const upstreamAsRefs: LensShotRef[] = upstreamStagingRefs.map((item) => ({
      category: ReferenceCategory.Staging,
      // 带 edgeId，删除时可直接定位连线
      id: 'upstream:' + item.edgeId,
      name: item.label || $('站位参考图'),
      imgUrl: item.previewUrl,
    }))
    return [...refs, ...upstreamAsRefs]
  }, [refs, upstreamStagingRefs, language])

  /** 提交生成用的提示词：优先分镜提示词草稿，为空回退分镜剧本 */
  const effectivePrompt = useCallback((): string => {
    const promptText = shotPromptForModel(promptDraft).trim()
    if (promptText) return promptText
    return String(scriptDraft || '').trim()
  }, [promptDraft, scriptDraft])

  /**
   * 保存分镜：把画布上的分镜提示词、分镜剧本、时长、时间段写回节点数据与 lens 业务表。
   *
   * <p>lens_storyboard 是分镜数据的唯一真源，画布节点只是投影，
   * 因此必须调用 /api/storyboard/edit，不能只改节点数据（否则重新打开画布就丢了）。</p>
   */
  const handleSave = useCallback(async () => {
    // 时长与提交生成同一口径收敛，避免「保存的秒数」和「实际下发的秒数」不一致
    const duration = clampDuration(durationValue, minDuration, maxDuration)
    const patch = {
      prompt: shotPromptForModel(promptDraft),
      scriptContent: scriptDraft,
      timeOfDay: timeDraft,
      ...(duration === null ? null : { time: duration }),
    }
    if (savingPrompt.current) return
    const storyboardId = String(data.entityId ?? '')
    const dramaId = String(data.sourceProjectId ?? '')
    if (!storyboardId || !dramaId) {
      setSaveState($('缺少分镜身份，无法保存'))
      return
    }
    savingPrompt.current = true
    let bodySaved = false
    try {
      const saved = await saveShotPromptReferences(id, dramaId, storyboardId, promptDraft, seenPromptKeys.current, async () => {
        await editStoryboard({ id: storyboardId, dramaId, ...patch })
        bodySaved = true
      })
      if (!saved) return
      const draft = latestDraft.current
      if (draft.promptDraft === promptDraft && draft.scriptDraft === scriptDraft && draft.timeDraft === timeDraft) {
        const latest = useRFStore.getState()
        if (latest.nodes.some(node => node.id === id && String(node.data.entityId) === storyboardId && String(node.data.sourceProjectId) === dramaId)) latest.updateNodeData(id, patch)
      }
      setSaveState($('分镜已保存'))
    } catch (err) {
      const msg = err instanceof Error ? err.message : $('未知错误')
      setSaveState((bodySaved ? $('正文已保存，移除参考失败，请重试：') : $('保存失败：')) + msg)
    } finally {
      savingPrompt.current = false
    }
  }, [id, data.entityId, data.sourceProjectId, promptDraft, scriptDraft, timeDraft, durationValue, minDuration, maxDuration])

  /**
   * 智能提示词：生成当前分镜的生视频提示词。
   *
   * <p>能力迁移自视频节点底部工具栏的「智能提示词」（TaskNode.handleSmartGenerateVideoPrompt），
   * 差异只有三处：
   * 1. 上游文本上下文取画布连线上的上游文本节点（与视频节点同一采集函数）；
   * 2. 分镜没有上游文本连线时，用分镜自身剧本作为上下文；
   * 3. 结果写回节点提示词草稿与 node data.prompt，提交生成时直接使用。
   */
  const handleSmartGeneratePrompt = useCallback(async () => {
    if (smartPromptLoading) return
    const state = useRFStore.getState()
    const upstreamContext = collectUpstreamVideoTextContext(state.nodes, state.edges, id)
    const ownScript = String(scriptDraft || data.scriptContent || '').trim()
    const contextText = upstreamContext.combinedText.trim() || ownScript
    if (!contextText) {
      toast($('请先填写分镜剧本或连接上游文本节点，再智能生成分镜提示词'), 'warning')
      return
    }

    const systemPrompt = [
      '你是 TapCanvas 的视频提示词生成助手。',
      '你的唯一任务是根据上游文本上下文，输出当前视频节点唯一的最终执行 prompt。',
      '只输出最终 prompt 正文，不要解释、不要标题、不要 Markdown、不要 JSON。',
      '若上游文本冲突严重或信息不足以生成稳定 prompt，必须只输出一行：ERROR: 具体原因。',
    ].join('\n')

    const durationForPrompt = clampDuration(durationValue, minDuration, maxDuration)
    const durationText = durationForPrompt === null
      ? (typeof data.time === 'number' ? String(data.time) : '')
      : String(durationForPrompt)
    const refsText = refs.length
      ? '本分镜引用资产：' + refs.map((ref) => (REF_LABEL[ref.category] || '引') + '·' + ref.name).join('、')
      : null
    const currentDraft = shotPromptForModel(promptDraft).trim()
    const promptText = [
      '请基于以下上下文，生成当前分镜视频的最终执行 prompt。',
      '视频参数：时长=' + durationText + 's；画幅=' + (aspectValue || '16:9'),
      refsText,
      currentDraft ? '当前节点已有 prompt 草稿（可参考但不要机械复述）：\n' + currentDraft : null,
      '上游文本上下文（按画布连接顺序拼接）：',
      contextText,
      '输出要求：',
      '- 只输出最终视频 prompt 正文。',
      '- 把明确的镜头顺序、动作、场景、节奏、台词线索和连续性约束压缩进一条连贯 prompt。',
      '- 不要返回“Shot 1/镜头 1/分点列表/说明文字”。',
      '- 如果证据冲突或不足，请输出 ERROR。',
    ]
      .filter(Boolean)
      .join('\n\n')

    try {
      setSmartPromptLoading(true)
      const ui = useUIStore.getState()
      const apiKey = (ui.publicApiKey || '').trim()
      const token = getAuthToken()
      if (!apiKey && !token) {
        toast($('请先登录后再试'), 'error')
        return
      }
      // 精修模型沿用节点当前选择的模型（lens 模型 value 即应用ID，接口接受该标识）
      const candidateModel = String(modelValue || data.model || '').trim()
      const matchedModel = candidateModel ? findModelOptionByIdentifier(models, candidateModel) : null
      const promptRefineModelAlias = matchedModel ? getModelOptionRequestAlias(models, matchedModel.value) : ''
      const taskRes = await runPublicTask(apiKey, {
        request: {
          kind: 'prompt_refine',
          prompt: promptText,
          extras: {
            systemPrompt,
            ...(promptRefineModelAlias ? { modelAlias: promptRefineModelAlias } : {}),
            persistAssets: false,
          },
        },
      })
      const nextPrompt = extractTextFromTaskResult(taskRes.result).trim()
      if (!nextPrompt) throw new Error($('模型未返回视频提示词'))
      if (nextPrompt.indexOf('ERROR') === 0 || nextPrompt.indexOf('ERROR:') === 0) {
        throw new Error(nextPrompt.replace(/^ERROR\s*:\s*/i, '').trim() || $('上游文本不足，无法生成视频提示词'))
      }
      setPromptDraft(nextPrompt)
      // 写回 node data.prompt（与 lens 分镜 prompt 同口径，生成时直接下发）
      useRFStore.getState().updateNodeData(id, { prompt: nextPrompt })
      toast($('已根据上下文生成分镜提示词'), 'success')
    } catch (error: unknown) {
      const message = error instanceof Error && error.message ? error.message : $('生成视频提示词失败')
      toast(message, 'error')
    } finally {
      setSmartPromptLoading(false)
    }
  }, [
    aspectValue,
    modelValue,
    data.scriptContent,
    data.time,
    durationValue,
    id,
    maxDuration,
    minDuration,
    modelValue,
    models,
    promptDraft,
    refs,
    scriptDraft,
    smartPromptLoading,
  ])

  /**
   * 切换场景/道具的"有真人"标记。
   *
   * <p>与分镜板一致：写回 lens_asset_image.has_human（PUT /api/lensImage），
   * 成功后再同步画布节点 refs，保证提交生视频任务时 needsSync 与业务表一致。
   *
   * @param ref 引用对象（场景/道具的 id 即 lens_asset_image.id）
   */
  const toggleHasHuman = useCallback(async (ref: LensShotRef) => {
    if (ref.category !== 2 && ref.category !== 3) return // 只允许场景和道具
    if (!ref.id) return

    // 有真人=1，无人=0（与分镜板 toggleHasHuman 口径一致）
    const newVal = ref.hasHuman ? 0 : 1
    const imageId = Number(ref.id)
    if (!Number.isFinite(imageId) || imageId <= 0) {
      setSaveState($('标记失败：资产图片ID无效'))
      return
    }

    try {
      await editReference(imageId, ref.name || null, null, null, newVal)

      // 接口成功后同步画布节点 refs（提交任务时据此写 needsSync）
      const updatedRefs = (data.refs || []).map((r) =>
        r.id === ref.id && r.category === ref.category
          ? { ...r, hasHuman: newVal }
          : r
      )
      useRFStore.getState().updateNodeData(id, { refs: updatedRefs })

      setSaveState(newVal ? $('已标记为有真人') : $('已标记为无人'))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setSaveState($('标记失败：') + msg)
    }
  }, [data.refs, id])

  const dramaIdForPolling = String(data.sourceProjectId ?? '')
  const storyboardIdForPolling = String(data.entityId ?? '')
  const episodeNumForPolling = Number(data.episodeNum ?? 1)
  const startStatusPolling = useCallback(() => {
    if (unsubscribeStatus.current || !dramaIdForPolling || !storyboardIdForPolling) return
    unsubscribeStatus.current = subscribeShotStatus(dramaIdForPolling, episodeNumForPolling, id, storyboardIdForPolling, (status) => {
      unsubscribeStatus.current = null
      const state = useRFStore.getState()
      const node = state.nodes.find(item => item.id === id)
      if (!node || String(node.data.entityId) !== storyboardIdForPolling ||
          String(node.data.sourceProjectId) !== dramaIdForPolling || Number(node.data.episodeNum ?? 1) !== episodeNumForPolling) return
      if (node.data.videoStatus !== status) state.updateNodeData(id, { videoStatus: status })
    })
  }, [id, dramaIdForPolling, storyboardIdForPolling, episodeNumForPolling])

  // 节点身份变化后清理订阅，并拒绝旧提交的响应。
  useLayoutEffect(() => {
    setSubmitting(false)
    return () => {
      unsubscribeStatus.current?.()
      unsubscribeStatus.current = null
      submissionScope.current++
      submissionLock.current = false
    }
  }, [startStatusPolling])

  useLayoutEffect(() => {
    if (generating) startStatusPolling()
    else {
      unsubscribeStatus.current?.()
      unsubscribeStatus.current = null
    }
  }, [generating, startStatusPolling])

  /** 提交分镜生视频任务（走 lens /api/storyboardTask/submit，与分镜板一致） */
  const handleGenerate = useCallback(async () => {
    // 用同步锁防止 React 重渲染前的重复提交。
    if (submissionLock.current || generating) return
    const showValidation = (message: string) => {
      setSaveState(message)
      toast(message, 'warning')
    }
    const storyboardId = String(data.entityId ?? '')
    const dramaId = String(data.sourceProjectId ?? '')
    const episodeNum = Number(data.episodeNum ?? 1)
    if (!storyboardId || !dramaId) {
      showValidation($('缺少分镜身份，无法生成'))
      return
    }
    if (savingPrompt.current) {
      showValidation($('分镜正在保存，请稍候'))
      return
    }
    try {
      const state = useRFStore.getState()
      const assets = collectConfirmedShotPromptRefs(promptDraft, state.nodes, dramaId)
      const savedKeys = new Set(refs.map(referenceKey))
      if (assets.some(asset => !savedKeys.has(referenceKey(asset)))) {
        showValidation($('请先保存分镜以关联提示词资产'))
        return
      }
    } catch (error) {
      showValidation(error instanceof Error ? error.message : $('引用资产无效'))
      return
    }
    if (!modelValue) {
      showValidation($('请先选择生视频模型'))
      return
    }
    // 检查模型列表是否加载完成
    if (models.length === 0) {
      showValidation($('模型列表加载中，请稍后重试'))
      return
    }
    // 时长：按秒/按时长计费模型的必填参数，缺失时后端 /api/storyboardTask/submit
    // 会在余额预检抛「参数错误，缺少时长」，任务根本无法落库。
    // 取节点上显式选择的时长（默认回填分镜自身时长），并夹到所选模型的 min~max 区间内。
    const duration = clampDuration(durationValue, minDuration, maxDuration)
    if (duration === null) {
      showValidation($('请先选择生成时长'))
      return
    }
    // 获取所选模型的 channel（后端 StoryboardTaskController.submit 必填参数）
    const selectedModelChannel = selectedModel?.channel || ''
    if (!selectedModelChannel) {
      // 调试信息：列出所有模型的 value 和 channel，便于排查
      const modelDebug = models.map((m) => ({ value: m.value, label: m.label, channel: m.channel }))
      console.warn('[LensShotNode] channel 缺失调试:', { modelValue, models: modelDebug })
      showValidation($t('提交失败：模型 {{v1}} 缺少 channel 配置', { v1: modelValue }))
      return
    }
    const scope = submissionScope.current
    submissionLock.current = true
    setSubmitting(true)
    setSaveState($('任务提交中…'))
    try {
      // 构造 refImages 对象数组（与 RuoYi-Vue3 格式一致）
      const refImagesArray = [
        // 节点直接引用的资产（refs）
        ...refs.map((ref) => {
          if (!ref.imgUrl) return null
          // category: 1=角色, 2=场景, 3=道具, 4=站位, 0=其他
          if (ref.category === 1 && ref.id) {
            // 角色资产：使用 type: 'role' 并带上 id
            return { type: 'role', id: Number(ref.id), url: ref.imgUrl, name: ref.name || '角色' }
          } else {
            // 场景/道具/站位：使用 type: 'url'，needsSync 根据 hasHuman 决定；
            // 站位参考显式标记，后端据此把没有业务关系的画布站位图注入位置参考图
            return {
              type: 'url',
              url: ref.imgUrl,
              name: ref.name || '参考图',
              needsSync: !!ref.hasHuman,
              ...(ref.category === 4 ? { assetType: 'staging_reference' } : null),
            }
          }
        }).filter(Boolean),
        // 上游连线进来的参考图：已按业务引用去重（同一张图不会既算业务引用又算连线）
        ...upstreamExtraRefs.map((item) => ({
          type: 'url',
          url: item.previewUrl,
          name: item.label || '参考图',
          needsSync: false,
          // 站位参考图显式标记：后端据此把画布连线图注入位置参考图。
          // assetRefId 在后端是数字资产ID，画布节点ID是 uuid，只在纯数字时传，避免后端解析失败
          ...(item.isStagingReference
            ? {
                assetType: 'staging_reference',
                ...(Number.isFinite(Number(item.sourceNodeId)) ? { assetRefId: item.sourceNodeId } : null),
              }
            : null)
        }))
      ]

      await submitShotVideo({
        dramaId,
        episodeNum,
        storyboardId,
        model: modelValue,
        appid: Number(modelValue) || undefined,
        channel: selectedModelChannel,
        prompt: effectivePrompt(),
        aspectRatio: aspectValue,
        resolution: resolutionValue,
        duration,
        refImages: JSON.stringify(refImagesArray),
      })
      if (submissionScope.current !== scope) return
      const state = useRFStore.getState()
      if (!state.nodes.some(node => node.id === id && String(node.data.entityId) === storyboardId && String(node.data.sourceProjectId) === dramaId)) return
      state.updateNodeData(id, { videoStatus: VIDEO_STATUS_GENERATING })
      startStatusPolling()
      setSaveState($('已提交生视频任务'))
      toast($('已提交生视频任务，生成中…'), 'success')
    } catch (err) {
      if (submissionScope.current !== scope) return
      const msg = $('提交失败：') + (err instanceof Error ? err.message : $('未知错误'))
      setSaveState(msg)
      toast(msg, 'error')
    } finally {
      if (submissionScope.current === scope) {
        submissionLock.current = false
        setSubmitting(false)
      }
    }
  }, [id, data.entityId, data.sourceProjectId, data.episodeNum, generating, startStatusPolling, effectivePrompt, promptDraft, modelValue, models, selectedModel, refs, upstreamExtraRefs, aspectValue, resolutionValue, durationValue, minDuration, maxDuration])

  /**
   * 剪辑：复用画布视频节点的 WebCut 剪辑入口。
   *
   * <p>剪辑结果落成新的画布视频节点（与视频节点行为一致），不覆盖分镜当前视频；
   * 分镜要采用新视频仍走「任务结果 → 采纳」，避免剪辑动作隐式改写业务表。
   */
  const handleClip = useCallback(() => {
    const src = String(data.selectedImageUrl || '').trim()
    if (!src) {
      toast($('当前分镜没有可剪辑的视频'), 'error')
      return
    }
    const baseTitle = '分镜' + String(data.storyboardOrder ?? '-')
    const sourceNode = useRFStore.getState().nodes.find((node) => node.id === id)
    const basePosition = sourceNode?.position ?? { x: 0, y: 0 }
    useUIStore.getState().openWebCutVideoEditModal({
      nodeId: id,
      videoUrl: src,
      videoTitle: baseTitle,
      onApply: async (result) => {
        // 剪辑结果落成新的视频节点，与来源节点右侧对齐，不覆盖分镜当前视频
        const newNodeId = genTaskNodeId()
        useRFStore.setState((state) => ({
          nodes: [...state.nodes.map((node) => ({ ...node, selected: false })), {
            id: newNodeId,
            type: 'taskNode' as const,
            position: { x: Number(basePosition.x) + 520, y: Number(basePosition.y) },
            data: {
              label: baseTitle + $('-剪辑'),
              kind: 'video',
              videoUrl: result.url,
              videoResults: [{ url: result.url, thumbnailUrl: result.thumbnailUrl || null, title: baseTitle }],
              videoPrimaryIndex: 0,
              videoThumbnailUrl: result.thumbnailUrl || null,
              videoTitle: baseTitle,
              serverAssetId: result.assetId,
            },
            selected: true,
          }],
        }))
        const created = useRFStore.getState().nodes.some((node) => node.id === newNodeId)
        if (!created) {
          toast($('剪辑已上传，但未能创建新视频节点'), 'error')
          return
        }
        toast($('剪辑结果已生成新视频节点'), 'success')
      },
    })
  }, [data.selectedImageUrl, data.storyboardOrder, id])

  /** 抽帧预览的提示出口：抽帧逻辑在公共组件 VideoFramePreview 内，回调统一走节点 toast */
  const handleFramePreviewNotify = useCallback((message: string, level: 'success' | 'error') => {
    toast(message, level)
  }, [])

  /**
   * 查看历史：分镜节点的历史生视频任务由画布宿主的任务结果抽屉承载
   * （与视频节点「查看历史」等价：只读展示该分镜历史生成结果并可采纳）。
   */
  const handleViewHistory = useCallback(() => {
    if (!onOpenTaskResult) {
      toast($('当前画布未提供任务结果入口'), 'error')
      return
    }
    onOpenTaskResult(id)
  }, [id, onOpenTaskResult])

  // 画布缩放档位（缩小方向量化到 0.1；放大方向 >=1 不需要反补，直接返回 1）。
  // 选中描边/柔光/标题按 1/zoom 反补，保证缩小画布后选中节点依然看得清、定位得到。
  // 性能：滚轮缩放的每一格原始 zoom 都会变，量化越细节点重渲染越频繁；0.1 档约 5% 尺寸误差，肉眼不可辨。
  const canvasZoomStep = useStore((state) => {
    const zoom = state.transform?.[2] || 1
    if (zoom >= 1) return 1
    return Math.max(0.15, Math.round(zoom * 10) / 10)
  })
  const zoomCompensation = canvasZoomStep > 0 && canvasZoomStep < 1 ? Math.min(1 / canvasZoomStep, 3) : 1
  // 标题反缩放单独限幅：1/zoom 全量会把标题放得过大、压满标题栏，这里封顶 1.6 倍
  const titleScale = canvasZoomStep > 0 && canvasZoomStep < 1 ? Math.min(1 / canvasZoomStep, 1.6) : 1

  // 横屏：宽 800、高按比例（16:9→450）；竖屏：高度限制 720、宽度随高度收窄（9:16→720×405），视频完整不裁切
  const HEADER_HEIGHT = 44
  const REFS_BAR_HEIGHT = 38
  // 视频内容区在媒体上方还有「标题行 + 抽帧操作行」，计入节点高度避免内容溢出
  const VIDEO_CONTENT_CHROME_HEIGHT = 76
  const VERTICAL_MAX_HEIGHT = 720
  const mediaHeight = mediaAspect
    ? Math.max(96, mediaAspect >= 1 ? Math.round(800 / mediaAspect) : Math.min(VERTICAL_MAX_HEIGHT, Math.round(800 / mediaAspect)))
    : 450
  const shellWidth = mediaAspect && mediaAspect < 1 ? Math.round(mediaHeight * mediaAspect) : 800

  // 媒体尺寸确定后节点高度会变化：若该分镜在组合框内，多次补适配组框高度
  // （刷新时媒体加载可能晚于首次适配，多时机重试避免视频超出组合框）
  useEffect(() => {
    const fitParentGroup = () => {
      const parentId = useRFStore.getState().nodes.find((n) => n.id === id)?.parentId
      if (parentId) useRFStore.getState().fitGroupToChildren(parentId)
    }
    const timers = [160, 500, 1200].map((delay) => window.setTimeout(fitParentGroup, delay))
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [id, mediaHeight, mediaAspect])
  // 有视频结果时内容区为视频节点同款 VideoContent（含抽帧操作行），高度需把其内部占位计入
  const isVideoResult = hasResult && data.selectFileType === 1
  const contentChromeHeight = isVideoResult ? VIDEO_CONTENT_CHROME_HEIGHT : 0
  const shellHeight = mediaHeight + contentChromeHeight + HEADER_HEIGHT + (showRefs && refs.length > 0 ? REFS_BAR_HEIGHT : 0)

  // 选中态：描边与外圈按 1/zoom 反补，缩小画布后视觉粗细恒定；柔光半径封顶避免小比例下散成雾。
  // 未选中节点完全不变，避免干扰其它节点。
  const selectedBorderWidth = 2 * zoomCompensation
  const selectedRingWidth = 4 * zoomCompensation
  const selectedGlowRadius = Math.min(22 * zoomCompensation, 28)
  const selectedGlowSpread = 2 * zoomCompensation
  const selectedAccentColor = isDark ? '#4C8DFF' : '#2563eb'

  const shell = {
    background: isDark ? 'var(--canvas-surface-node)' : 'rgba(255,255,255,0.98)',
    border: selected
      ? `${selectedBorderWidth}px solid ${selectedAccentColor}`
      : isDark ? '1px solid rgba(255,255,255,0.06)' : '1px solid rgba(15,23,42,0.08)',
    boxShadow: selected
      ? `0 0 0 ${selectedRingWidth}px ${isDark ? 'rgba(76,141,255,0.28)' : 'rgba(37,99,235,0.22)'}, 0 0 ${selectedGlowRadius}px ${selectedGlowSpread}px ${isDark ? 'rgba(76,141,255,0.22)' : 'rgba(37,99,235,0.16)'}, 0 8px 24px rgba(0,0,0,0.12)`
      : '0 4px 16px rgba(0,0,0,0.08)',
    // 选中时轻微提亮，让节点从深色画布浮起（未选中不受影响）
    filter: selected ? 'brightness(1.06)' : undefined,
    color: isDark ? '#f0f0f0' : '#1d2129',
    borderRadius: 12,
    // 宽度随视频比例、高度随视频比例（+顶部栏/引用行高）
    width: shellWidth,
    height: shellHeight,
    position: 'relative' as const,
    display: 'flex' as const,
    flexDirection: 'column' as const,
    overflow: 'hidden' as const,
  }

  return (
    <div className="tc-task-node lens-shot-node" style={shell}>
      <GenerationOverlay visible={generating || submitting} status="running" />
      <Handle className="lens-shot-handle" type="target" position={Position.Left} />
      <Handle className="lens-shot-handle" type="source" position={Position.Right} />

      {/* 顶部栏：分镜号 + 时长（紧跟序号左侧）+ 状态圆点（时长取分镜 time 字段或视频实际时长） */}
      {/* 标题栏按 1/zoom 反向缩放：画布缩小时标题在屏幕上的字号不变，配合 ban 选中描边便于定位。
          容器高度同步放大，避免反缩放后盖住下方视频内容。 */}
      <div
        className="lens-shot-header-scale-box"
        style={{
          height: HEADER_HEIGHT * (titleScale > 1 ? titleScale : 1),
          flex: '0 0 auto',
          position: 'relative',
          overflow: 'hidden',
        }}
      >
      <div
        className="lens-shot-header"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          height: 44,
          padding: '0 12px',
          borderBottom: '1px solid rgba(127,127,127,0.18)',
          // 标题基准字号 22px：与时长胶囊、选中胶囊同一视觉尺度，反缩放后也不至于撑满标题栏
          fontSize: 22,
          fontWeight: 600,
          lineHeight: 1.25,
          ...(titleScale > 1
            ? { transform: `scale(${titleScale})`, transformOrigin: 'top left', width: `${100 / titleScale}%` }
            : null),
        }}
      >
        <span className="lens-shot-order" style={{ display: 'inline-flex', alignItems: 'baseline' }}>
          {/* 「分镜X」标题本身套胶囊样式（与时长胶囊同构），选中时高亮为品类蓝；不再额外渲染「选中」标签 */}
          <span
            className="lens-shot-order-chip"
            style={selected ? {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 600,
              fontSize: 22,
              color: isDark ? '#EAF2FF' : '#1D4ED8',
              background: isDark ? 'linear-gradient(135deg,#1B3A6B,#24508C)' : 'rgba(37,99,235,0.12)',
              border: isDark ? '1px solid rgba(96,165,250,0.62)' : '1px solid rgba(37,99,235,0.32)',
              padding: '1px 10px',
              borderRadius: 999,
              lineHeight: 1.25,
            } : undefined}
          >
            {$('分镜')}{data.storyboardOrder ?? '-'}
          </span>
          {mediaSeconds != null && (
            <span className="lens-shot-duration" style={{ fontWeight: 600, marginLeft: 14, fontSize: 22, color: '#8ab4ff', background: 'rgba(91,141,239,0.16)', padding: '1px 9px', borderRadius: 999, lineHeight: 1.2 }}>
              {formatSeconds(mediaSeconds)}
            </span>
          )}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {/* 任务结果入口：只读查看该分镜的历史生视频任务（懒加载，点开才查） */}
          {onOpenTaskResult && (
            <Tooltip label={$("任务结果")} position="top" withArrow>
              <ActionIcon
                className="lens-shot-task-result-btn"
                variant="subtle"
                size="sm"
                aria-label={$("任务结果")}
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenTaskResult(id)
                }}
              >
                <IconListSearch size={16} />
              </ActionIcon>
            </Tooltip>
          )}
          <StatusDot data={data} />
        </span>
      </div>
      </div>

      {/* 中间区：视频（复用视频节点 VideoContent）/ 图片 / 脚本 */}
      <div className="lens-shot-body" style={{ flex: 1, minHeight: 0, padding: 8, overflow: 'hidden' }}>
        {hasResult ? (
          isVideoResult ? (
            /* 视频区复用视频节点同款视觉：标题行（共 N 个视频 / 剪辑 / 查看历史）+ 抽帧预览 + 播放器 */
            <div
              className="video-content lens-shot-video-content"
              style={{
                width: '100%',
                height: '100%',
                minHeight: 0,
                borderRadius: 10,
                background: isDark ? 'var(--canvas-surface-node)' : 'rgba(255,255,255,0.98)',
                padding: 8,
                display: 'flex',
                flexDirection: 'column',
                flex: 1,
                gap: 6,
                color: isDark ? '#f0f0f0' : '#1d2129',
              }}
            >
              <Group className="video-content-header" justify="space-between" gap={4}>
                <Text className="video-content-header-text" size="xs" c="dimmed">
                  {$('共 1 个视频（主视频：第 1 个）')}
                </Text>
                <Group className="video-content-header-actions" gap={2}>
                  {/* 剪辑：复用视频节点的 WebCut 剪辑入口，结果落到新的画布视频节点 */}
                  <Button
                    className="video-content-clip-button"
                    size="compact-xs"
                    variant="subtle"
                    onClick={handleClip}
                    leftSection={<IconScissors className="video-content-clip-icon" size={12} />}
                  >
                    {$('剪辑')}
                  </Button>
                  {/* 查看历史：打开该分镜的历史生视频任务（与视频节点「查看历史」等价） */}
                  <Button
                    className="video-content-history-button"
                    size="compact-xs"
                    variant="subtle"
                    onClick={handleViewHistory}
                    leftSection={<IconClock className="video-content-history-icon" size={12} />}
                  >
                    {$('查看历史')}
                  </Button>
                </Group>
              </Group>

              {/* 抽帧预览：与视频节点共用同一组件（抽出的帧可拖到画布生成图片节点） */}
              <VideoFramePreview
                className="video-content-actions-row"
                videoUrl={String(data.selectedImageUrl || '')}
                durationSeconds={mediaSeconds}
                onNotify={handleFramePreviewNotify}
              />

              {/* 播放器：自绘控制条（去掉原生 controls，双击放大到该节点而不是浏览器全屏） */}
              <div className="lens-shot-video-wrap" style={{ position: 'relative', flex: 1, minHeight: 0 }}>
                <video
                  ref={videoRef}
                  className="lens-shot-media video-content-player"
                  src={String(data.selectedImageUrl || '')}
                  preload="metadata"
                  playsInline
                  onClick={togglePlay}
                  onDoubleClickCapture={(evt) => {
                    // 双击视频：放大到该节点（无原生 controls，不会触发浏览器全屏）
                    zoomToSelf(evt)
                  }}
                  onPlay={() => { pauseOtherVideos(); setIsPlaying(true) }}
                  onPause={() => setIsPlaying(false)}
                  onTimeUpdate={(evt) => setCurrentSec(evt.currentTarget.currentTime)}
                  onLoadedMetadata={(evt) => {
                    const video = evt.currentTarget
                    if (video.videoWidth > 0 && video.videoHeight > 0) {
                      setMediaAspect(video.videoWidth / video.videoHeight)
                    }
                    if (Number.isFinite(video.duration) && video.duration > 0) {
                      setMediaSeconds(Math.round(video.duration))
                      setDurationSec(video.duration)
                    }
                  }}
                  style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 8, display: 'block', background: isDark ? 'rgba(0,0,0,0.45)' : 'rgba(15,23,42,0.06)' }}
                />
                {/* 自绘视频控制条：播放/暂停 + 进度 + 时间 */}
                <div
                  className="lens-shot-video-controls"
                  style={{ position: 'absolute', left: 6, right: 6, bottom: 6, display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', borderRadius: 8, background: 'rgba(10,14,20,0.66)', backdropFilter: 'blur(8px)', zIndex: 2 }}
                  onDoubleClick={(evt) => { evt.stopPropagation(); zoomToSelf(evt) }}
                >
                  <Tooltip label={isPlaying ? $('暂停') : $('播放')} position="top" withArrow>
                    <span
                      className="lens-shot-video-toggle"
                      onClick={(evt) => { evt.stopPropagation(); togglePlay() }}
                      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 22, height: 22, borderRadius: 999, background: 'rgba(255,255,255,0.14)', color: '#fff', cursor: 'pointer', flexShrink: 0 }}
                    >
                      {isPlaying ? <IconPlayerPause size={14} /> : <IconPlayerPlay size={14} />}
                    </span>
                  </Tooltip>
                  <input
                    className="lens-shot-video-progress"
                    type="range"
                    min={0}
                    max={durationSec || 0}
                    step={0.1}
                    value={currentSec}
                    onClick={(evt) => evt.stopPropagation()}
                    onChange={(evt) => {
                      const video = videoRef.current
                      const next = Number(evt.currentTarget.value)
                      if (video) { video.currentTime = next }
                      setCurrentSec(next)
                    }}
                    style={{ flex: 1, minWidth: 0, accentColor: '#60a5fa' }}
                  />
                  <Text size="xs" style={{ color: 'rgba(255,255,255,0.85)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                    {formatClock(currentSec)} / {formatClock(durationSec || mediaSeconds || 0)}
                  </Text>
                </div>
              </div>
            </div>
          ) : (
            <img
              className="lens-shot-media"
              src={data.selectedImageUrl}
              alt={$("分镜图")}
              style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 6, display: 'block' }}
              onLoad={(e) => {
                const img = e.currentTarget
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setMediaAspect(img.naturalWidth / img.naturalHeight)
                }
              }}
            />
          )
        ) : (
          <div className="lens-shot-script" style={{ fontSize: 24, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', height: '100%', overflow: 'auto' }}>
            {data.scriptContent || $('（暂无脚本）')}
          </div>
        )}
      </div>

      {/* 底部引用行：场景/道具/角色/站位（画布顶部「引用」开关控制，作为节点底部独立一行，不悬浮不遮挡媒体内容） */}
      {showRefs && refs.length > 0 && (
        <div className="lens-shot-refs" style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px', borderTop: '1px solid rgba(127,127,127,0.16)', flexWrap: 'wrap', flexShrink: 0 }}>
          {refs.map((ref) => {
            // 说话者状态以节点 speakerName（完整角色名，逗号分隔）为准，refs 的 isSpeaker 只作补充
            const isSpeakerRef = Boolean(ref.isSpeaker)
              || String(data.speakerName || '').split(',').map((name) => name.trim()).includes(String(ref.name || '').trim())
            return (
            <Tooltip key={String(ref.category) + '-' + String(ref.id)} label={ref.name} position="top" withArrow>
              <span className="lens-shot-ref" style={{ position: 'relative', display: 'inline-flex', cursor: ref.category === 1 ? 'pointer' : 'default' }}>
                {ref.imgUrl ? (
                  <img className="lens-shot-ref-img" src={ossThumb(ref.imgUrl)} alt={ref.name} style={{ width: 30, height: 30, objectFit: 'cover', borderRadius: 4, border: '1px solid rgba(127,127,127,0.2)' }} />
                ) : (
                  <span className="lens-shot-ref-empty" style={{ width: 30, height: 30, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: 4, border: '1px solid rgba(127,127,127,0.2)', fontSize: 10, opacity: 0.7 }}>{ref.name.slice(0, 1)}</span>
                )}
                {/* 节点引用行上的说话者角标：口径与工具栏一致（完整角色名、绿色=说话者/灰色=未说话） */}
                {ref.category === 1 && (
                  <span
                    className={['lens-shot-speaker', isSpeakerRef ? 'is-speaker' : ''].filter(Boolean).join(' ')}
                    onClick={(e) => { e.stopPropagation(); toggleSpeaker(id, data, ref) }}
                    title={isSpeakerRef ? $('取消说话者') : $('设为说话者')}
                    style={{
                      position: 'absolute', right: -4, top: -4, width: 14, height: 14, borderRadius: '50%',
                      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                      background: isSpeakerRef ? '#22c55e' : 'rgba(127,127,127,0.45)', color: '#fff',
                      fontSize: 9, boxShadow: '0 0 0 1.5px rgba(255,255,255,0.85)',
                    }}
                  >
                    🎤
                  </span>
                )}
              </span>
            </Tooltip>
            )
          })}
        </div>
      )}

      {/* 单击选中时节点下方浮出编辑面板；框选只做多选高亮、不弹编辑面板
          （editingNodeId 仅由单击/双击设置，框选开始会被清空）。底部工具栏保持分镜视频节点原有布局 */}
      {selected && !marqueeSelecting && editingNodeId === id && (
        <NodeToolbar className="lens-shot-edit-toolbar" position={Position.Bottom} align="center">
          {/* 工具栏内双击一律吞掉：不放大节点、不触发画布聚焦，避免编辑时误触导致视图位移。
              必须在捕获阶段拦截（onDoubleClickCapture），冒泡阶段画布可能已先响应。 */}
          <div
            className="tc-task-node__toolbar-frame tc-task-node__toolbar-frame--media"
            data-no-node-dblclick="1"
            onDoubleClickCapture={(e) => {
              e.stopPropagation()
              e.preventDefault()
            }}
            onDoubleClick={(e) => {
              e.stopPropagation()
            }}
            onWheelCapture={(e) => {
              // 弹窗区域内滚轮不触发画布缩放（内部可滚动元素自行滚动）
              e.stopPropagation()
            }}
            style={{
              position: 'relative',
              zIndex: 3001,
              width: 'min(800px, calc((100vw - 48px)))',
              // 面板随内容完整展开；只有下方编辑框承载长文本滚动。
              overflow: 'visible',
              transformOrigin: 'top center',
              transform: 'scale(1)',
            }}
          >
            <div className="tc-task-node__toolbar-content tc-task-node__toolbar-content--media">
              {/* 弹窗标题行：左侧「上游参考」，中间「分镜#N」真正居中（三列 grid：1fr auto 1fr） */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', marginBottom: 10 }}>
                <Text size="xs" fw={600} c="dimmed" style={{ letterSpacing: 0.4, whiteSpace: 'nowrap' }}>{$('上游参考')}</Text>
                <Text size="md" fw={700} style={{ textAlign: 'center', letterSpacing: 0.5, whiteSpace: 'nowrap' }}>{$('分镜#')}{data.storyboardOrder ?? '-'}</Text>
                {/* 与标题同一行，固定在编辑工具栏右上角。 */}
                <Group className="lens-shot-task-toolbar-actions" justify="flex-end" wrap="nowrap">
                  {onOpenTaskResult && (
                    <Button
                      className="lens-shot-task-results nodrag nopan"
                      size="compact-xs" variant="subtle" color="gray"
                      leftSection={<IconListSearch className="lens-shot-task-results-icon" size={14} />}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => { event.stopPropagation(); onOpenTaskResult(id) }}
                    >{$('任务结果')}</Button>
                  )}
                </Group>
              </div>

              {/* 上游参考：缩略图 + 添加按钮（卡片化缩略图，底部显示名称，顶部显示分身名） */}
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, flexWrap: 'wrap', marginBottom: 2 }}>
                {displayRefs.length > 0 ? displayRefs.map((ref) => {
                  const fullName = ref.name || ''
                  // 子角色/子场景：底部主名取 refs 里存的主名（后端 parentId 口径），顶部显示子造型名
                  const { baseName, variantName } = ref.parentId
                    ? splitRefNames(fullName, ref.baseName || fullName, ref.variantName)
                    : { baseName: fullName, variantName: '' }
                  // 底部名称截取：超过 5 个字直接截断为前 5 个字，末尾补一个「.」（不用省略号）
                  const displayName = baseName.length > REF_NAME_MAX_CHARS ? baseName.slice(0, REF_NAME_MAX_CHARS) + '.' : baseName
                  // 是否场景或道具（需要显示"无人"/"有真人"按钮）
                  const needsHumanToggle = ref.category === 2 || ref.category === 3
                  // 是否角色（需要显示说话者开关）：与分镜板一致，只有角色能设说话者
                  const isRoleRef = ref.category === 1
                  // 说话者判定：以节点 speakerName（完整角色名，逗号分隔）为准，refs 里的 isSpeaker 只作补充
                  const isSpeakerRef = Boolean(ref.isSpeaker)
                    || String(data.speakerName || '').split(',').map((name) => name.trim()).includes(String(ref.name || '').trim())
                  
                  return (
                    <div key={String(ref.category) + '-' + String(ref.id)} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                      {/* 顶部：子角色/子场景的子造型名（主身份不显示，保持行高一致用固定高度占位） */}
                      <Text
                        size="xs"
                        c={isDark ? 'gray.3' : 'dark.6'}
                        fw={600}
                        title={variantName ? fullName : undefined}
                        style={{
                          height: 14,
                          maxWidth: 64,
                          lineHeight: '14px',
                          textAlign: 'center',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {variantName || (ref.category === 4 ? $('站位参考') : '\u00A0')}
                      </Text>
                      {/*
                       * 参考图卡片：单击打开站内大图预览（用原图，与任务结果参考图一致）。
                       * 原先只有 grab 光标、无任何点击/拖拽逻辑；角标（真人/说话者）与删除按钮内部已 stopPropagation，不会误触预览。
                       */}
                      <span
                        className="lens-shot-toolbar-reference"
                        role={ref.imgUrl ? 'button' : undefined}
                        aria-label={ref.imgUrl ? $('预览参考图 ') + ref.name : undefined}
                        style={{ position: 'relative', display: 'inline-flex', cursor: ref.imgUrl ? 'zoom-in' : 'default', flexDirection: 'column' }}
                        onClick={(event) => {
                          if (!ref.imgUrl) return
                          event.stopPropagation()
                          useUIStore.getState().openPreview({ url: ref.imgUrl, kind: 'image', name: ref.name })
                        }}
                      >
                        {/* 左上角"无人"/"有真人"按钮（仅场景和道具） */}
                        {needsHumanToggle && (
                          <span 
                            className="nodrag nopan"
                            style={{ 
                              position: 'absolute', 
                              top: 2, 
                              left: 2, 
                              fontSize: 9, 
                              lineHeight: 1, 
                              padding: '2px 4px', 
                              borderRadius: 3, 
                              background: ref.hasHuman ? 'rgba(30,144,255,0.85)' : 'rgba(100,100,100,0.75)', 
                              color: 'rgba(255,255,255,0.95)', 
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 2,
                              backdropFilter: 'blur(4px)',
                              // 文案不换行：2 个字 + 图标在 64px 图内单行放得下
                              whiteSpace: 'nowrap',
                              zIndex: 2
                            }}
                            onClick={(event) => {
                              event.stopPropagation()
                              void toggleHasHuman(ref)
                            }}
                            title={ref.hasHuman ? $('点击标记为无人') : $('点击标记为真人')}
                          >
                            <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor">
                              <path d="M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/>
                            </svg>
                            {/* 角标文案精简为「真人」/「无人」，避免小尺寸下折行遮挡图片 */}
                            <span>{ref.hasHuman ? $('真人') : $('无人')}</span>
                          </span>
                        )}
                        
                        {ref.imgUrl ? (
                          <img src={ossThumb(ref.imgUrl)} alt={ref.name} style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 8, border: '1px solid rgba(127,127,127,0.18)' }} />
                        ) : (
                          <span style={{ width: 64, height: 64, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: 8, border: '1px solid rgba(127,127,127,0.18)', fontSize: 12, opacity: 0.7 }}>{baseName.slice(0, 1)}</span>
                        )}

                        {/*
                         * 说话者开关（仅角色）：与分镜板「说话者/未说话」按钮等价。
                         * 放在左下角，图标用微信语音消息那种「声波」形，选中绿色、未选中灰色。
                         */}
                        {isRoleRef && (
                          <span
                            className="nodrag nopan"
                            role="button"
                            aria-label={isSpeakerRef ? $('取消说话者') : $('设为说话者')}
                            title={isSpeakerRef ? $('取消说话者') : $('设为说话者')}
                            style={{
                              position: 'absolute',
                              left: 2,
                              bottom: 2,
                              width: 18,
                              height: 18,
                              borderRadius: 9,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'pointer',
                              // 选中绿色、未选中灰色；加半透明白描边保证在任意底色上可辨
                              background: isSpeakerRef ? 'rgba(34,197,94,0.92)' : 'rgba(110,110,110,0.78)',
                              color: 'rgba(255,255,255,0.95)',
                              backdropFilter: 'blur(4px)',
                              boxShadow: '0 0 0 1px rgba(255,255,255,0.6)',
                              zIndex: 3,
                            }}
                            onClick={(event) => {
                              event.stopPropagation()
                              setSaveState(toggleSpeaker(id, data, ref))
                            }}
                          >
                            {/* 声波图标：左侧圆点 + 两道弧，视觉近似微信语音消息按钮 */}
                            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                              <circle cx="3.2" cy="8" r="1.15" fill="currentColor" stroke="none" />
                              <path d="M6.6 4.9a4.6 4.6 0 0 1 0 6.2" />
                              <path d="M9.4 2.9a8 8 0 0 1 0 10.2" />
                            </svg>
                          </span>
                        )}

                        {/* 删除按钮 */}
                        <ActionIcon
                          className="lens-shot-toolbar-reference-remove nodrag nopan"
                          size={18} variant="filled" color="dark"
                          aria-label={$('删除 ') + ref.name + $(' 引用及连线')}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation()
                            // 连线来源的站位参考：删画布连线；业务引用：删资产关联关系
                            if (String(ref.id).startsWith('upstream:')) {
                              const edgeId = String(ref.id).slice('upstream:'.length)
                              if (edgeId) useRFStore.getState().deleteEdge(edgeId)
                              return
                            }
                            void disconnectShotReference(id, ref).catch((error: unknown) => {
                              const msg = error instanceof Error ? error.message : String(error)
                              setSaveState($('删除参考失败：') + msg)
                            })
                          }}
                          /* 容器已取消 overflow 裁剪，按钮可轻微出界并浮在图片上层（zIndex 3） */
                          style={{ position: 'absolute', right: -4, top: -4, zIndex: 3 }}
                        >
                          <IconX size={12} stroke={2.5} />
                        </ActionIcon>
                      </span>
                      
                      {/* 底部：主角色名/主场景名（子资产的名称只在顶部显示） */}
                      <Text size="xs" c="dimmed" style={{ maxWidth: 64, textAlign: 'center', lineHeight: 1.2, whiteSpace: 'nowrap' }} title={variantName ? baseName : fullName}>{displayName}</Text>
                    </div>
                  )
                }) : (
                  <Text size="xs" c="dimmed">{$('暂无引用资产')}</Text>
                )}
                {/*
                 * 添加参考按钮：复用生图节点上游参考的「+」样式（tc-task-node__upstream-reference-add：虚线框 + IconPlus 居中），
                 * 尺寸放大到与参考卡片一致（64×64）；外层与参考卡片同样的「顶部占位 + 图 + 底部占位」三段结构，保证与图片同一行对齐。
                 */}
                <div className="lens-shot-reference-add-column" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                  <Text size="xs" style={{ height: 14, lineHeight: '14px' }}>{'\u00A0'}</Text>
                  <Menu trigger="click-hover" openDelay={100} closeDelay={180} withinPortal zIndex={3500}>
                    <Menu.Target>
                      <button
                        type="button"
                        className="tc-task-node__upstream-reference-add lens-shot-reference-add nodrag nopan"
                        aria-label={$("添加参考")}
                        // 生图节点该样式只按暗色设计（浅色图标），亮色下改用深色图标，避免看不清
                        style={{ width: REF_CARD_SIZE, height: REF_CARD_SIZE, borderRadius: 8, ...(isDark ? null : { color: '#4e5969', background: 'rgba(148,163,184,0.12)' }) }}
                      >
                        <IconPlus size={20} stroke={2} />
                      </button>
                    </Menu.Target>
                    <Menu.Dropdown className="lens-shot-reference-menu nodrag nopan">
                      <Menu.Item className="lens-shot-reference-menu__canvas" onClick={openCanvasPicker}>{$('从画布选择参考')}</Menu.Item>
                      <Menu.Item className="lens-shot-reference-menu__library" onClick={() => { useUIStore.getState().closeCanvasReferencePicker(); setAssetPickerOpened(true) }}>{$('从资产库选择参考')}</Menu.Item>
                    </Menu.Dropdown>
                  </Menu>
                  <Text size="xs" style={{ lineHeight: 1.2 }}>{'\u00A0'}</Text>
                </div>
              </div>
              {/* 编辑区：时长 + 分镜提示词/剧本 切换 + 智能提示词 + 保存；提示词为分镜生视频提示词 data.prompt */}
              <Group justify="space-between" align="center" mb={6} style={{ marginTop: 10 }}>
                <Group gap={8} align="center" wrap="nowrap">
                  <Text size="sm" fw={600}>{promptMode === 'prompt' ? $('分镜提示词') : $('分镜剧本')}</Text>
                  {/* 时长：选项范围随所选模型配置（minDuration~maxDuration），与分镜板分镜任务面板一致 */}
                  <Select
                    size="xs"
                    w={78}
                    data={durationOptions}
                    value={durationValue === null ? null : String(durationValue)}
                    onChange={(v) => {
                      const next = v === null ? null : Number(v)
                      const durationNext = next !== null && Number.isFinite(next) ? Math.trunc(next) : null
                      setDurationValue(durationNext)
                      // 同步写回节点数据 + 分镜板（/api/storyboard/edit，与分镜板面板 saveStoryboardTime 同一出口）
                      useRFStore.getState().updateNodeData(id, { time: durationNext })
                      const storyboardId = String(data.entityId ?? '')
                      const dramaId = String(data.sourceProjectId ?? '')
                      if (durationNext !== null && storyboardId && dramaId) {
                        void editStoryboard({ id: storyboardId, dramaId, time: durationNext }).catch((err: unknown) => {
                          const msg = err instanceof Error ? err.message : $('未知错误')
                          setSaveState($('时长同步失败：') + msg)
                        })
                      }
                    }}
                    placeholder={$("时长")}
                    aria-label={$("生成时长")}
                  />
                </Group>
                <Group className="lens-shot-prompt-header-actions" gap={8} align="center" justify="flex-end" wrap="nowrap">
                  {/* 智能提示词：迁移自视频节点底部的智能提示词；当前依赖 TapCanvas 原生接口，暂不开放 */}
                  <Tooltip label={$("智能提示词（待开放）")} position="top" withArrow>
                    <ActionIcon
                      className="lens-shot-smart-prompt nodrag nopan"
                      variant="light"
                      color="blue"
                      size="md"
                      aria-label={$("智能提示词")}
                      loading={smartPromptLoading}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation()
                        // 暂不开放：走 TapCanvas 原生接口（API_BASE），lens 部署下不可用
                        if (!SMART_PROMPT_AVAILABLE) {
                          toast($('待开放'), 'warning')
                          return
                        }
                        void handleSmartGeneratePrompt()
                      }}
                    >
                      <IconBrain size={16} />
                    </ActionIcon>
                  </Tooltip>
                  <Button className="lens-shot-save-storyboard" size="xs" variant="outline" onClick={() => void handleSave()}>{$('保存分镜')}</Button>
                  <Switch
                    className="lens-shot-prompt-mode-switch"
                    size="xs"
                    label={$("提示词")}
                    checked={promptMode === 'prompt'}
                    onChange={(e) => setPromptMode(e.currentTarget.checked ? 'prompt' : 'script')}
                  />
                </Group>
              </Group>
              <ShotPromptEditor
                key={promptMode}
                mode={promptMode}
                refs={displayRefs}
                dramaId={String(data.sourceProjectId ?? '')}
                value={promptMode === 'prompt' ? promptDraft : scriptDraft}
                onChange={promptMode === 'prompt' ? changePromptDraft : setScriptDraft}
              />

              {/* 底部控制栏：模型 + 画幅 + 分辨率 + 积分 + 生成；保存位于上方提示词开关前。 */}
              <div className="tc-task-node__toolbar-controls--footer tc-task-node__toolbar-controls--media-footer">
                <Group gap={8} align="flex-end" wrap="nowrap" style={{ flex: 1, minWidth: 0 }}>
                  <Select
                    size="xs"
                    searchable
                    clearable
                    style={{ flex: 1, minWidth: 0 }}
                    data={models.map((m) => ({ value: m.value, label: m.label, disabled: m.disabled }))}
                    value={modelValue}
                    onChange={handleModelChange}
                    placeholder={models.length ? $('选择生视频模型') : $('暂无可用模型')}
                  />
                  {/* 画幅：选项来自所选模型 others.supportedRatios，未配置时用通用兜底 */}
                  <Select
                    size="xs"
                    w={92}
                    data={aspectOptions.map((v) => ({ value: v, label: v }))}
                    value={aspectValue}
                    onChange={(v) => setAspectValue(v ?? aspectValue)}
                    aria-label={$("画幅")}
                  />
                  {/* 分辨率：选项来自所选模型 resolutions，未配置时用通用兜底 */}
                  <Select
                    size="xs"
                    w={92}
                    data={resolutionOptions.map((v) => ({ value: v, label: v }))}
                    value={resolutionValue}
                    onChange={(v) => setResolutionValue(v ?? resolutionValue)}
                    aria-label={$("分辨率")}
                  />
                  <Text size="xs" fw={600} style={{ whiteSpace: 'nowrap', padding: '3px 9px', borderRadius: 999, background: 'rgba(127,127,127,0.12)' }}>{consumePoints === null ? $('积分未配置') : String(consumePoints) + $(' 积分')}</Text>
                  <Button size="xs" variant="filled" loading={submitting} disabled={submitting || generating} onClick={() => void handleGenerate()}>{$('生成')}</Button>
                </Group>
              </div>
              {saveState && <Text size="xs" c="dimmed" mt={8} style={{ textAlign: 'right' }}>{saveState}</Text>}
            </div>
          </div>
        </NodeToolbar>
      )}

      <LensReferencePicker
        opened={assetPickerOpened}
        dramaId={String(data.sourceProjectId || '')}
        existingKeys={(data.refs || []).map(referenceKey)}
        onClose={() => setAssetPickerOpened(false)}
        onConfirm={(assets) => connectShotReferences(id, assets)}
      />
    </div>
  )
}

export default memo(ScopedLensShotNode)