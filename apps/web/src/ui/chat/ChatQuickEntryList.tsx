import React from 'react'
import {
  IconArrowRight,
  IconBook,
  IconBulb,
  IconCrosshair,
  IconFolder,
  IconPhoto,
  IconSparkles,
  IconUpload,
  IconVideo,
  IconWand,
} from '@tabler/icons-react'
import { $ } from '../../canvas/i18n'
import type { LensAgentQuickTask } from '../../api/lensAgentChat'

/** 后端 icon 枚举 → tabler 图标（未知枚举回退 IconSparkles） */
const QUICK_ENTRY_ICONS: Record<string, typeof IconSparkles> = {
  sparkles: IconSparkles,
  book: IconBook,
  upload: IconUpload,
  wand: IconWand,
  folder: IconFolder,
  bulb: IconBulb,
  video: IconVideo,
  image: IconPhoto,
  cursor: IconCrosshair,
}

type ChatQuickEntryListProps = {
  /** 后端配置的快捷任务（已按 sortOrder 排序，调用方控制数量） */
  actions: LensAgentQuickTask[]
  /** 点击入口后按 actionType 执行（加载技能 / 填充输入框 / 预留类型提示） */
  onRun: (action: LensAgentQuickTask) => void
}

/**
 * 空会话快捷入口列表（参考竞品：图标 + 标题 + 右箭头）。
 *
 * <p>只在会话为空时展示在输入框上方；入口数据来自后端快捷任务配置
 * {@code GET /api/canvas/agent/quick-tasks}，按 actionType 交给 AiChatDialog 执行。</p>
 */
export function ChatQuickEntryList({ actions, onRun }: ChatQuickEntryListProps): JSX.Element | null {
  if (actions.length === 0) return null
  return (
    <div className="tc-ai-chat__quick-entries" role="list" aria-label={$('快捷任务')}>
      {actions.map((action) => {
        const Icon = QUICK_ENTRY_ICONS[action.icon] || IconSparkles
        return (
          // 外层只承担 listitem 语义，按钮保留原生 button 语义（避免 role=listitem 覆盖点击/键盘行为）
          <div key={action.taskKey} role="listitem" className="tc-ai-chat__quick-entry-item">
            <button
              type="button"
              className="tc-ai-chat__quick-entry"
              title={action.description || action.title}
              onClick={() => onRun(action)}
            >
              <span className="tc-ai-chat__quick-entry-icon" aria-hidden="true">
                <Icon size={16} className="tc-ai-chat__quick-entry-icon-svg" />
              </span>
              <span className="tc-ai-chat__quick-entry-label">{action.title}</span>
              <IconArrowRight className="tc-ai-chat__quick-entry-arrow" size={14} aria-hidden="true" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
