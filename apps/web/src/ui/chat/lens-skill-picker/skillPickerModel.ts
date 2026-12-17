/**
 * 技能弹层纯函数模型。
 *
 * <p>把「Tab 过滤 / 关键词过滤 / 空态文案 / 展示名回退」从面板组件中拆出，
 * 便于单测覆盖，也避免组件内堆叠业务判断。</p>
 */
import type { LensAgentSkill } from '../lensAgentSkills'

/** 技能弹层 Tab：通用 / 收藏 / 我的 */
export type SkillPickerTab = 'general' | 'favorite' | 'mine'

/** Tab 定义（数组顺序即界面展示顺序） */
export const SKILL_PICKER_TABS: ReadonlyArray<{ key: SkillPickerTab; label: string }> = [
  { key: 'general', label: '通用' },
  { key: 'favorite', label: '收藏' },
  { key: 'mine', label: '我的' },
]

/** 技能弹层空态文案（中文原词，渲染时走 $() 翻译） */
export type SkillPickerEmptyState = {
  /** 空态标题 */
  title: string
  /** 空态补充提示 */
  hint: string
}

/**
 * 按 Tab 过滤技能：通用=quickMenu，收藏=favorite，我的=mine。
 *
 * @param skills 后端返回的技能列表
 * @param tab 当前 Tab
 * @returns 属于该 Tab 的技能（保持原顺序，不修改入参）
 */
export function filterSkillsByTab(
  skills: ReadonlyArray<LensAgentSkill>,
  tab: SkillPickerTab,
): LensAgentSkill[] {
  switch (tab) {
    case 'favorite':
      return skills.filter((skill) => skill.favorite)
    case 'mine':
      return skills.filter((skill) => skill.mine)
    case 'general':
    default:
      return skills.filter((skill) => skill.quickMenu)
  }
}

/**
 * 归一化搜索词：去首尾空白并转小写。
 *
 * @param keyword 原始搜索词
 * @returns 用于比较的搜索词；空值返回空串
 */
export function normalizeSkillKeyword(keyword: string | null | undefined): string {
  return String(keyword || '').trim().toLowerCase()
}

/**
 * 按关键词过滤技能：命中 name / key / description 任一即保留。
 *
 * @param skills 技能列表
 * @param keyword 搜索词（空串返回全部）
 * @returns 过滤后的技能（保持原顺序，不修改入参）
 */
export function filterSkillsByKeyword(
  skills: ReadonlyArray<LensAgentSkill>,
  keyword: string | null | undefined,
): LensAgentSkill[] {
  const normalized = normalizeSkillKeyword(keyword)
  if (!normalized) return [...skills]
  return skills.filter((skill) => [skill.name, skill.key, skill.description]
    .some((field) => String(field || '').toLowerCase().includes(normalized)))
}

/**
 * 组合过滤：先按 Tab 再按关键词。
 *
 * @param skills 技能列表
 * @param tab 当前 Tab
 * @param keyword 搜索词
 * @returns 当前 Tab 下命中搜索词的技能
 */
export function filterPickerSkills(
  skills: ReadonlyArray<LensAgentSkill>,
  tab: SkillPickerTab,
  keyword: string | null | undefined,
): LensAgentSkill[] {
  return filterSkillsByKeyword(filterSkillsByTab(skills, tab), keyword)
}

/**
 * 解析当前 Tab 的空态文案（通用空态提示到技能管理页开启「对话快捷展示」）。
 *
 * @param tab 当前 Tab
 * @returns 空态标题与补充提示
 */
export function resolveSkillPickerEmptyState(tab: SkillPickerTab): SkillPickerEmptyState {
  switch (tab) {
    case 'favorite':
      return { title: '暂无收藏技能', hint: '在 SKILL 超市收藏技能后会出现在这里' }
    case 'mine':
      return { title: '暂无我创建的技能', hint: '在 SKILL 超市创建技能后会出现在这里' }
    case 'general':
    default:
      return { title: '暂无通用技能', hint: '可在技能管理页为技能开启「对话快捷展示」后再回到这里查看' }
  }
}

/**
 * 技能行展示名：名称为空时回退到 key，不制造假名称。
 *
 * @param skill 技能
 * @returns 展示名
 */
export function resolveSkillDisplayName(skill: LensAgentSkill): string {
  const name = String(skill.name || '').trim()
  return name || String(skill.key || '').trim()
}
