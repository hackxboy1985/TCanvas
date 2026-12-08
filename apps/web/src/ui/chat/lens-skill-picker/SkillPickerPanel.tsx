import React from 'react'
import { IconCheck, IconSearch, IconSparkles } from '@tabler/icons-react'
import { $ } from '../../../canvas/i18n'
import type { LensAgentSkill } from '../lensAgentSkills'
import type { ChatQuickActionPreset } from '../quickActions'
import {
  SKILL_PICKER_TABS,
  filterPickerSkills,
  resolveSkillDisplayName,
  resolveSkillPickerEmptyState,
  shouldShowQuickTasks,
  type SkillPickerQuickTaskSection,
  type SkillPickerTab,
} from './skillPickerModel'

type SkillPickerPanelProps = {
  /** 技能列表（由当前 Tab 过滤展示） */
  skills: LensAgentSkill[]
  /** 技能列表是否加载中 */
  loading: boolean
  /** 当前已启用技能 key（用于行高亮与 ✓ 标记） */
  activeSkillKey: string | null
  /** 对话发送中：禁用技能/任务点击 */
  disabled: boolean
  /** 快捷任务分组（仅「通用」Tab 且搜索为空时展示） */
  quickTaskSections: SkillPickerQuickTaskSection[]
  /** 选择技能（由父级负责关闭弹层） */
  onSelect: (skill: LensAgentSkill) => void
  /** 执行快捷任务（由父级负责关闭弹层并复用 runQuickPreset） */
  onRunQuickTask: (action: ChatQuickActionPreset) => void
}

/**
 * Agent 对话技能弹层内容：标题 Skill + 3 Tab + 搜索 + 技能列表 + 快捷任务。
 *
 * <p>只负责展示与本地筛选；技能拉取/启用、快捷任务执行由 AiChatDialog 负责。
 * 组件随弹层关闭而卸载，因此每次打开都会回到「通用」Tab 且搜索为空。</p>
 */
export function SkillPickerPanel({
  skills,
  loading,
  activeSkillKey,
  disabled,
  quickTaskSections,
  onSelect,
  onRunQuickTask,
}: SkillPickerPanelProps): JSX.Element {
  // 当前 Tab：通用 / 收藏 / 我的
  const [tab, setTab] = React.useState<SkillPickerTab>('general')
  // 搜索关键词：在当前 Tab 内按 name/key/description 过滤
  const [keyword, setKeyword] = React.useState('')
  const visibleSkills = React.useMemo(
    () => filterPickerSkills(skills, tab, keyword),
    [keyword, skills, tab],
  )
  const emptyState = React.useMemo(() => resolveSkillPickerEmptyState(tab), [tab])
  // 搜索无结果与「该 Tab 本来就没有技能」是两种不同情况，避免误导用户去管理页配置
  const hasKeyword = keyword.trim().length > 0
  const emptyTitle = hasKeyword ? '未找到匹配 Skill' : emptyState.title
  const emptyHint = hasKeyword ? '换个关键词试试' : emptyState.hint
  const showQuickTasks = shouldShowQuickTasks(tab, keyword) && quickTaskSections.length > 0

  return (
    <div className="tc-ai-chat__skill-picker" data-testid="skill-picker-panel">
      <div className="tc-ai-chat__skill-picker-head">
        <span className="tc-ai-chat__skill-picker-title">Skill</span>
      </div>

      <div className="tc-ai-chat__skill-picker-toolbar">
        <div className="tc-ai-chat__skill-picker-tabs" role="tablist" aria-label={$('技能分类')}>
          {SKILL_PICKER_TABS.map((item) => {
            const active = tab === item.key
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={active}
                className={active
                  ? 'tc-ai-chat__skill-picker-tab tc-ai-chat__skill-picker-tab--active'
                  : 'tc-ai-chat__skill-picker-tab'}
                onClick={() => setTab(item.key)}
              >
                {$(item.label)}
              </button>
            )
          })}
        </div>
        <label className="tc-ai-chat__skill-picker-search">
          <IconSearch className="tc-ai-chat__skill-picker-search-icon" size={14} />
          <input
            className="tc-ai-chat__skill-picker-search-input"
            type="search"
            autoComplete="off"
            aria-label={$('搜索 Skill')}
            placeholder={$('搜索 Skill')}
            value={keyword}
            onChange={(event) => setKeyword(event.currentTarget.value)}
          />
        </label>
      </div>

      <div className="tc-ai-chat__skill-picker-body" role="listbox" aria-label={$('技能列表')}>
        {loading ? (
          <div className="tc-ai-chat__skill-picker-state" role="status">{$('加载技能中…')}</div>
        ) : null}

        {!loading && visibleSkills.length === 0 ? (
          <div className="tc-ai-chat__skill-picker-empty" role="status">
            <span className="tc-ai-chat__skill-picker-empty-title">{$(emptyTitle)}</span>
            <span className="tc-ai-chat__skill-picker-empty-hint">{$(emptyHint)}</span>
          </div>
        ) : null}

        {visibleSkills.map((skill) => {
          const selected = activeSkillKey === skill.key
          return (
            <button
              key={skill.key}
              type="button"
              role="option"
              aria-selected={selected}
              className={selected
                ? 'tc-ai-chat__skill-picker-item tc-ai-chat__skill-picker-item--selected'
                : 'tc-ai-chat__skill-picker-item'}
              onClick={() => onSelect(skill)}
              disabled={disabled}
            >
              <span className="tc-ai-chat__skill-picker-item-icon" aria-hidden="true">
                <IconSparkles size={15} />
              </span>
              <span className="tc-ai-chat__skill-picker-item-main">
                <span className="tc-ai-chat__skill-picker-item-title-row">
                  <span className="tc-ai-chat__skill-picker-item-name">{resolveSkillDisplayName(skill)}</span>
                  <span className="tc-ai-chat__skill-picker-item-key">{`/${skill.key}`}</span>
                </span>
                {skill.description ? (
                  <span className="tc-ai-chat__skill-picker-item-desc">{skill.description}</span>
                ) : null}
              </span>
              {selected ? (
                <IconCheck className="tc-ai-chat__skill-picker-item-check" size={14} />
              ) : null}
            </button>
          )
        })}

        {showQuickTasks ? (
          <div className="tc-ai-chat__skill-picker-quick">
            <div className="tc-ai-chat__skill-picker-quick-title">{$('快捷任务')}</div>
            {quickTaskSections.map((section) => (
              <div className="tc-ai-chat__skill-picker-quick-group" key={section.key}>
                <div className="tc-ai-chat__skill-picker-quick-group-title">{$(section.label)}</div>
                {section.actions.map((action) => (
                  <button
                    key={action.key}
                    type="button"
                    className="tc-ai-chat__skill-picker-task"
                    onClick={() => onRunQuickTask(action)}
                    disabled={disabled || action.disabled === true}
                  >
                    <span className="tc-ai-chat__skill-picker-task-label">{action.label}</span>
                    <span className="tc-ai-chat__skill-picker-task-desc">{action.description}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
