/**
 * 画布自由节点「小说转剧本」结果 → 自由画布节点（纯函数，无副作用）。
 *
 * <p>输入 {@code /api/canvas/novelToScript} 返回的剧本正文，输出一个 kind=scriptDoc 的文本节点：
 * 外观与普通文本节点一致（可编辑），但 kind 为 scriptDoc 时节点工具栏显示「拆分镜」入口，
 * 且不再显示「转剧本」，避免用户对剧本重复转剧本。</p>
 *
 * <p>不写 lens 业务表、不连带执行任何节点；后续拆分镜由用户点击该节点的「拆分镜」按钮触发。</p>
 */
import type { Node } from '@xyflow/react'

import { $ } from '../canvas/i18n'

/** 剧本节点来源标记：挂在 data.source 上，标记为画布自由节点（不属于 lens 业务投影） */
export const FREEFORM_NOVEL_TO_SCRIPT_SOURCE = 'freeform_novel_to_script'

/** 新建剧本节点的默认宽度（与文本节点默认宽度一致） */
const SCRIPT_NODE_WIDTH = 420

/** 新建剧本节点的默认高度（文本节点会按内容自动重新测量） */
const SCRIPT_NODE_HEIGHT = 420

/** 生成本地唯一节点 id（优先浏览器原生 UUID；与画布其他程序化节点保持同口径） */
function generateScriptNodeId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `freeform-script-${crypto.randomUUID()}`
  }
  return `freeform-script-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 生成剧本节点的入参 */
export interface BuildFreeformScriptNodeOptions {
  /** 来源文本节点 id（仅用于追溯与避免重复生成提示，不影响执行） */
  sourceNodeId: string
  /** 来源节点展示名（可空，写入 data 便于用户识别） */
  sourceLabel?: string
  /** 生成的剧本正文（必填） */
  screenplay: string
  /** 新节点在画布中的期望位置（左上角） */
  position: { x: number; y: number }
}

/**
 * 构造一个「剧本」自由节点。
 *
 * @param options 来源、剧本正文与位置
 * @returns 可直接写入画布 store / flow 的 taskNode
 */
export function buildFreeformScriptNode(options: BuildFreeformScriptNodeOptions): Node {
  const screenplay = String(options.screenplay || '').trim()
  if (!screenplay) {
    throw new Error($('转剧本结果为空，未生成剧本节点'))
  }
  return {
    id: generateScriptNodeId(),
    type: 'taskNode',
    position: { x: options.position.x, y: options.position.y },
    data: {
      // scriptDoc 与 text 同属文本节点（taskNodeSchema 归一到 text 渲染），但保留契约值供 UI 区分「剧本」
      kind: 'scriptDoc',
      label: $('剧本'),
      autoLabel: false,
      prompt: screenplay,
      nodeWidth: SCRIPT_NODE_WIDTH,
      nodeHeight: SCRIPT_NODE_HEIGHT,
      source: FREEFORM_NOVEL_TO_SCRIPT_SOURCE,
      convertedFromNodeId: options.sourceNodeId,
      ...(String(options.sourceLabel || '').trim()
        ? { convertedFromLabel: String(options.sourceLabel).trim() }
        : null),
    },
  } as Node
}
