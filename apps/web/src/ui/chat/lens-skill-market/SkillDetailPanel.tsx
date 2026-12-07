/**
 * 技能详情面板（右侧 400px）。
 *
 * <p>展示名称、归属/更新时间、级别/可见性/分类/标签、Markdown+HTML 安全渲染的说明、
 * 价格与扣费提示，以及「使用 / 编辑 / 删除」操作；编辑删除仅服务端 canEdit/canDelete 为真时显示。</p>
 */
import { ActionIcon, Loader, Tooltip } from '@mantine/core';
import {
  IconEdit,
  IconHeart,
  IconInfoCircle,
  IconPlayerPlay,
  IconRefresh,
  IconThumbUp,
  IconTrash,
  IconWallet,
} from '@tabler/icons-react';
import { $, $t } from '../../../canvas/i18n';
import { SkillDescriptionMarkdown } from './SkillDescriptionMarkdown';
import type { SkillMarketCharge, SkillMarketDetail } from './skillMarketTypes';
import {
  formatSkillCount,
  formatSkillUpdateTime,
  resolveSkillLevelClass,
  resolveSkillLevelSubtitle,
  resolveSkillLevelText,
  resolveSkillVisibilityClass,
  resolveSkillVisibilityText,
} from './skillMarketUi';

/** 组件参数 */
type SkillDetailPanelProps = {
  /** 选中技能的详情；未选中时为 null */
  item: SkillMarketDetail | null;
  /** 该技能的计费信息 */
  charge: SkillMarketCharge | null;
  /** 详情加载中 */
  loading: boolean;
  /** 详情加载失败原因 */
  error: string;
  /** 重新加载详情 */
  onRetry: () => void;
  /** 使用技能 */
  onUse: (item: SkillMarketDetail) => void;
  /** 编辑技能 */
  onEdit: (item: SkillMarketDetail) => void;
  /** 删除技能 */
  onDelete: (item: SkillMarketDetail) => void;
  /** 收藏/取消收藏 */
  onToggleFavorite: (item: SkillMarketDetail) => void;
  /** 点赞/取消点赞 */
  onToggleLike: (item: SkillMarketDetail) => void;
  /** 收藏请求进行中（防重复点击） */
  favoritePending: boolean;
  /** 点赞请求进行中（防重复点击） */
  likePending: boolean;
  /** 是否禁用「使用」（对话发送中） */
  useDisabled: boolean;
};

/**
 * 渲染详情面板。
 *
 * @param props 组件参数
 * @returns 右侧详情
 */
export function SkillDetailPanel({
  item,
  charge,
  loading,
  error,
  onRetry,
  onUse,
  onEdit,
  onDelete,
  onToggleFavorite,
  onToggleLike,
  favoritePending,
  likePending,
  useDisabled,
}: SkillDetailPanelProps): JSX.Element {
  if (loading) {
    return (
      <aside className="tc-skill-market__detail" aria-label={$('技能说明')}>
        <div className="tc-skill-market__detail-state">
          <Loader className="tc-skill-market__loader" size="sm" color="blue" />
          <span className="tc-skill-market__detail-state-text">{$('加载技能详情…')}</span>
        </div>
      </aside>
    );
  }

  if (error) {
    return (
      <aside className="tc-skill-market__detail" aria-label={$('技能说明')}>
        <div className="tc-skill-market__detail-state tc-skill-market__detail-state--error">
          <IconInfoCircle className="tc-skill-market__detail-state-icon" size={20} />
          <span className="tc-skill-market__detail-state-title">{$('技能详情加载失败')}</span>
          <span className="tc-skill-market__detail-state-text">{error}</span>
          <button type="button" className="tc-skill-market__btn" onClick={onRetry}>
            <IconRefresh className="tc-skill-market__btn-icon" size={14} />
            {$('重试')}
          </button>
        </div>
      </aside>
    );
  }

  if (!item) {
    return (
      <aside className="tc-skill-market__detail" aria-label={$('技能说明')}>
        <div className="tc-skill-market__detail-state">
          <span className="tc-skill-market__detail-state-icon-wrap">
            <IconInfoCircle className="tc-skill-market__detail-state-icon" size={20} />
          </span>
          <span className="tc-skill-market__detail-state-title">{$('还没有选中技能')}</span>
          <span className="tc-skill-market__detail-state-text">{$('点击左侧卡片，在这里查看能力范围与使用方式；卡片不会直接扣费。')}</span>
        </div>
      </aside>
    );
  }

  const isPaid = Boolean(charge && !charge.free);
  // 自己发布的收费技能：自己使用免费，但详情仍展示对其他用户的标价
  const ownPublishedPrice = item.mine && item.creditPrice > 0;
  const canUse = item.canUse;
  const useLabel = !canUse
    ? $('不可使用')
    : isPaid && charge
      ? $t('使用（扣 {{credit}} 积分）', { credit: charge.totalCredit })
      : $('使用该技能');
  const priceText = isPaid && charge
    ? $t('{{credit}} 积分', { credit: charge.totalCredit })
    : ownPublishedPrice
      ? $t('{{credit}} 积分', { credit: item.creditPrice })
      : $('免费');
  const priceHint = isPaid && charge
    ? $t('使用将扣除 {{credit}} 积分', { credit: charge.totalCredit })
    : ownPublishedPrice
      ? $t('自己使用免费；其他用户使用将扣 {{credit}} 积分', { credit: item.creditPrice })
      : $('使用不扣积分');
  const badgePriceClass = isPaid || ownPublishedPrice
    ? 'tc-skill-market__badge tc-skill-market__badge--paid'
    : 'tc-skill-market__badge tc-skill-market__badge--free';
  const payoutHint = isPaid && charge && charge.platformFee > 0 && !item.mine
    ? $t('技能 {{skillPrice}} + 平台使用费 {{platformFee}} = 共 {{total}} 积分，其中 {{skillPrice}} 积分给作者', {
      skillPrice: charge.skillPrice,
      platformFee: charge.platformFee,
      total: charge.totalCredit,
    })
    : '';
  const detailNote = item.level === 'SYSTEM'
    ? $('系统技能不可编辑；使用后会加入本轮对话')
    : $('使用后会加入本轮对话，不改变技能本身');

  return (
    <aside className="tc-skill-market__detail" aria-label={$('技能说明')}>
      <div className="tc-skill-market__detail-head">
        <div className="tc-skill-market__detail-eyebrow">
          <span className={resolveSkillLevelClass(item)}>{resolveSkillLevelText(item)}</span>
          <span className="tc-skill-market__detail-sep">·</span>
          <span className="tc-skill-market__detail-owner">{$(item.ownerName)}</span>
          <span className="tc-skill-market__detail-sep">·</span>
          <span>{$t('更新于 {{time}}', { time: formatSkillUpdateTime(item.updateTime) })}</span>
        </div>
        <h2 className="tc-skill-market__detail-title">{item.name}</h2>
        <p className="tc-skill-market__detail-sub">{resolveSkillLevelSubtitle(item)}</p>
      </div>

      <div className="tc-skill-market__detail-scroll">
        <div className="tc-skill-market__detail-badges">
          <span className={resolveSkillVisibilityClass(item)}>
            {resolveSkillVisibilityText(item)}
          </span>
          <span className="tc-skill-market__badge tc-skill-market__badge--community">{$(item.categoryLabel)}</span>
          <span className={badgePriceClass}>{priceText}</span>
        </div>

        <div className="tc-skill-market__detail-social">
          <span className="tc-skill-market__detail-stat" title={$t('累计使用 {{count}} 次', { count: item.useCount })}>
            <IconPlayerPlay className="tc-skill-market__detail-stat-icon" size={12} />
            <span>{$t('使用 {{count}}', { count: formatSkillCount(item.useCount) })}</span>
          </span>
          <button
            type="button"
            className={item.favorited
              ? 'tc-skill-market__social-btn tc-skill-market__social-btn--favorite tc-skill-market__social-btn--active'
              : 'tc-skill-market__social-btn tc-skill-market__social-btn--favorite'}
            aria-pressed={item.favorited}
            aria-label={item.favorited ? $('取消收藏') : $('收藏')}
            disabled={favoritePending}
            onClick={() => onToggleFavorite(item)}
          >
            <IconHeart
              className="tc-skill-market__social-btn-icon"
              size={12}
              fill={item.favorited ? 'currentColor' : 'none'}
            />
            <span>{$t('收藏 {{count}}', { count: formatSkillCount(item.favoriteCount) })}</span>
          </button>
          <button
            type="button"
            className={item.liked
              ? 'tc-skill-market__social-btn tc-skill-market__social-btn--like tc-skill-market__social-btn--active'
              : 'tc-skill-market__social-btn tc-skill-market__social-btn--like'}
            aria-pressed={item.liked}
            aria-label={item.liked ? $('取消点赞') : $('点赞')}
            disabled={likePending}
            onClick={() => onToggleLike(item)}
          >
            <IconThumbUp
              className="tc-skill-market__social-btn-icon"
              size={12}
              fill={item.liked ? 'currentColor' : 'none'}
            />
            <span>{$t('点赞 {{count}}', { count: formatSkillCount(item.likeCount) })}</span>
          </button>
        </div>

        {isPaid && charge ? (
          <div className="tc-skill-market__charge-banner">
            <IconWallet className="tc-skill-market__charge-icon" size={14} />
            <span className="tc-skill-market__charge-text">
              <strong>{$t('付费技能：使用将扣除 {{credit}} 积分', { credit: charge.totalCredit })}</strong>
              {payoutHint ? $t('（{{detail}}）', { detail: payoutHint }) : ''}
              {charge.estimated
                ? $('；平台使用费未由市场接口返回，最终以服务端结算为准')
                : $('，确认后才会启用。')}
            </span>
          </div>
        ) : null}

        {item.description.trim() ? (
          <SkillDescriptionMarkdown className="tc-skill-market__markdown--detail" content={item.description} />
        ) : (
          <p className="tc-skill-market__detail-empty-desc">{$('该技能暂无说明')}</p>
        )}

        {item.tags.length > 0 ? (
          <div className="tc-skill-market__detail-tags">
            <span className="tc-skill-market__detail-tags-label">{$('标签')}</span>
            {item.tags.map((tag) => (
              <span className="tc-skill-market__detail-tag" key={tag}>{tag}</span>
            ))}
          </div>
        ) : null}

        {item.mine && item.skillKey ? (
          <div className="tc-skill-market__detail-key">
            <span className="tc-skill-market__detail-key-label">{$('技能标识')}</span>
            <code className="tc-skill-market__detail-key-value">{item.skillKey}</code>
          </div>
        ) : null}
      </div>

      <div className="tc-skill-market__detail-footer">
        <div className="tc-skill-market__price-row">
          <span className={isPaid || ownPublishedPrice
            ? 'tc-skill-market__price-big tc-skill-market__price-big--paid'
            : 'tc-skill-market__price-big'}
          >
            {priceText}
          </span>
          <span className="tc-skill-market__price-hint">{priceHint}</span>
        </div>
        <div className="tc-skill-market__detail-actions">
          {item.canEdit ? (
            <Tooltip className="tc-skill-market__tooltip" label={$('编辑技能')} withArrow>
              <ActionIcon
                className="tc-skill-market__btn tc-skill-market__btn-icon-only"
                variant="default"
                aria-label={$('编辑技能')}
                onClick={() => onEdit(item)}
              >
                <IconEdit className="tc-skill-market__btn-icon" size={14} />
              </ActionIcon>
            </Tooltip>
          ) : null}
          {item.canDelete ? (
            <Tooltip className="tc-skill-market__tooltip" label={$('删除技能')} withArrow>
              <ActionIcon
                className="tc-skill-market__btn tc-skill-market__btn-icon-only tc-skill-market__btn--danger"
                variant="default"
                aria-label={$('删除技能')}
                onClick={() => onDelete(item)}
              >
                <IconTrash className="tc-skill-market__btn-icon" size={14} />
              </ActionIcon>
            </Tooltip>
          ) : null}
          <button
            type="button"
            className="tc-skill-market__btn tc-skill-market__btn--primary tc-skill-market__detail-use"
            onClick={() => onUse(item)}
            disabled={useDisabled || !canUse}
          >
            <IconPlayerPlay className="tc-skill-market__btn-icon" size={14} />
            {useLabel}
          </button>
        </div>
        <div className="tc-skill-market__detail-note">
          <IconInfoCircle className="tc-skill-market__detail-note-icon" size={11} />
          {detailNote}
        </div>
      </div>
    </aside>
  );
}