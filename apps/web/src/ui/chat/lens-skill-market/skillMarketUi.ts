/**
 * SKILL 超市展示层纯函数（卡片/详情共用，避免两套徽标与时间格式）。
 */
import { $ } from '../../../canvas/i18n';
import { SKILL_LEVEL, SKILL_VISIBILITY, type SkillMarketItem } from './skillMarketTypes';

/** 级别徽标文案（我的优先于系统/社区）；渲染期翻译，切换语言立即生效 */
export function resolveSkillLevelText(item: SkillMarketItem): string {
  if (item.mine) return $('我的');
  if (item.level === SKILL_LEVEL.SYSTEM) return $('系统');
  return $('社区');
}

/** 级别徽标样式类 */
export function resolveSkillLevelClass(item: SkillMarketItem): string {
  if (item.mine) return 'tc-skill-market__badge tc-skill-market__badge--mine';
  if (item.level === SKILL_LEVEL.SYSTEM) return 'tc-skill-market__badge tc-skill-market__badge--system';
  return 'tc-skill-market__badge tc-skill-market__badge--community';
}

/** 可见性徽标样式类 */
export function resolveSkillVisibilityClass(item: SkillMarketItem): string {
  return item.visible === SKILL_VISIBILITY.PUBLIC
    ? 'tc-skill-market__badge tc-skill-market__badge--public'
    : 'tc-skill-market__badge tc-skill-market__badge--private';
}

/** 可见性文案（渲染期翻译） */
export function resolveSkillVisibilityText(item: SkillMarketItem): string {
  return item.visible === SKILL_VISIBILITY.PUBLIC ? $('公开') : $('私有');
}

/**
 * 压缩展示计数：1000 以上用 k，10000 以上用 w，避免小卡片被长数字撑开。
 *
 * @param value 原始计数
 * @returns 展示文案
 */
export function formatSkillCount(value: number): string {
  const count = Math.max(0, Math.floor(Number(value) || 0));
  if (count >= 10000) {
    return String(Math.round(count / 1000) / 10).replace(/\.0$/, '') + 'w';
  }
  if (count >= 1000) {
    return String(Math.round(count / 100) / 10).replace(/\.0$/, '') + 'k';
  }
  return String(count);
}

/**
 * 给单个技能打收藏/点赞补丁（乐观更新与失败回滚共用）。
 *
 * @param item        原技能
 * @param kind        favorite=收藏，like=点赞
 * @param active      目标状态
 * @param serverCount 服务端返回的最新计数；null=未返回，按 +/-1 推算
 * @returns 打过补丁的新技能对象
 */
export function patchSkillSocialCounts(
  item: SkillMarketItem,
  kind: 'favorite' | 'like',
  active: boolean,
  serverCount: number | null,
): SkillMarketItem {
  if (kind === 'favorite') {
    const nextCount = serverCount === null
      ? Math.max(0, item.favoriteCount + (active ? 1 : -1))
      : Math.max(0, serverCount);
    return { ...item, favorited: active, favoriteCount: nextCount };
  }
  const nextCount = serverCount === null
    ? Math.max(0, item.likeCount + (active ? 1 : -1))
    : Math.max(0, serverCount);
  return { ...item, liked: active, likeCount: nextCount };
}

/**
 * 格式化更新时间：兼容 "2026-12-03 15:20:11" 与 ISO 字符串。
 *
 * @param value 后端时间字符串
 * @returns 用于展示的日期时间；空值返回「未知」
 */
export function formatSkillUpdateTime(value: string): string {
  const normalized = String(value || '').trim().replace('T', ' ');
  if (!normalized) return $('未知');
  return normalized.slice(0, 16);
}

/**
 * 技能详情副标题。
 *
 * @param item 技能
 * @returns 副标题
 */
export function resolveSkillLevelSubtitle(item: SkillMarketItem): string {
  return item.level === SKILL_LEVEL.SYSTEM
    ? $('系统级技能 · 由官方维护')
    : $('用户级技能 · 内容经安全审核');
}

/**
 * 把技能说明压成卡片用纯文本摘要。
 *
 * <p>卡片空间只有两行，直接显示原始 Markdown/HTML 会出现「## 标题」「**加粗**」等噪声；
 * 这里只做展示层去标记，不改变详情里的安全 Markdown 渲染。</p>
 *
 * @param description 原始说明
 * @returns 纯文本摘要
 */
export function formatSkillDescriptionPlainText(description: string): string {
  return String(description || '')
    // 代码块、脚本/样式、图片、HTML 标签先整体移除（脚本正文也不能出现在摘要里）
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    // 链接只保留文字
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // 行首标题/引用/列表符号
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/^\d+\.\s+/gm, '')
    // 行内强调与代码标记
    .replace(/\*\*/g, '')
    .replace(/\*/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
