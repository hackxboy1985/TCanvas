import React from 'react'
import { Button, Tooltip } from '@mantine/core'
import { IconFileText, IconScissors } from '@tabler/icons-react'
import type { FreeformSplitActions } from '../../../CanvasRenderContext'
import { $ } from '../../../i18n'

/** 自由文本节点工具栏「转剧本 / 拆分镜」入参 */
type FreeformTextToolbarActionsProps = {
  /** 宿主注入的免剧能力（接口调用、节点落画布都在 hook 内完成） */
  actions: FreeformSplitActions
  /** 当前节点 id（接口返回后按它找到来源节点并定位新节点） */
  nodeId: string
  /** 当前节点纯文本正文（点击时直接作为接口入参） */
  text: string
  /** 与文本工具栏其它分隔线保持一致的颜色 */
  dividerColor: string
  /** 当前节点是否已是「剧本」节点（scriptDoc）：是则不再展示「转剧本」 */
  isScriptNode: boolean
}

/**
 * 自由文本节点工具栏的「转剧本 / 拆分镜」按钮。
 *
 * <p>按钮只负责触发：模型调用、错误提示、结果落成自由节点均由 {@code useFreeformSplit} 统一处理，
 * 节点不直接调 lens 接口，避免同一套编排在节点里再实现一份。</p>
 *
 * <p>流程：普通文本 →「转剧本」生成 kind=scriptDoc 的剧本节点 → 剧本节点→「拆分镜」。
 * 普通文本仍保留「拆分镜」，兼容历史自由文本直接拆镜的用法；转剧本与拆分镜共用同一把锁，
 * 任一进行中时另一个禁用。</p>
 */
export function FreeformTextToolbarActions({
  actions,
  nodeId,
  text,
  dividerColor,
  isScriptNode,
}: FreeformTextToolbarActionsProps): JSX.Element {
  const { splitting, convertingToScript, splitFreeform, convertToScript } = actions
  const busy = splitting || convertingToScript

  return (
    <>
      <div className="tc-task-node__text-inline-divider" style={{ width: 1, height: 20, background: dividerColor }} />
      {!isScriptNode && (
        <Tooltip label={$('用本节点正文生成剧本节点（仅落画布，不写入剧集剧本表）')} position="bottom" withArrow>
          <Button
            className="tc-task-node__text-inline-action tc-task-node__freeform-script-action"
            variant="light"
            size="compact-xs"
            radius="xl"
            loading={convertingToScript}
            disabled={busy && !convertingToScript}
            leftSection={<IconFileText size={13} />}
            onClick={() => convertToScript(nodeId, text)}
          >
            {$('转剧本')}
          </Button>
        </Tooltip>
      )}
      <Tooltip
        label={$('用本节点正文拆分镜，按镜头在画布上生成分镜节点与角色/场景/道具节点（不写入剧集分镜表）')}
        position="bottom"
        withArrow
      >
        <Button
          className="tc-task-node__text-inline-action tc-task-node__freeform-split-action"
          variant="light"
          size="compact-xs"
          radius="xl"
          loading={splitting}
          disabled={busy && !splitting}
          leftSection={<IconScissors size={13} />}
          onClick={() => splitFreeform(nodeId, text)}
        >
          {$('拆分镜')}
        </Button>
      </Tooltip>
    </>
  )
}
