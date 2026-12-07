/**
 * SKILL 超市卡片（约 150px 小卡）。
 *
 * <p>视觉以 doc/canvas-agent/mockups/skill-market-public.html 为准：
 * 顶部显示 系统/社区/我的 + 免费/收费 + 公开/私有；名称最多两行、说明两行截断；
 * 中部展示分类与首个标签；底部一行紧凑展示「使用 / 收藏 / 点赞」计数，
 * 其中收藏、点赞是小图标按钮，点击只切换状态、不触发卡片选中。
 * 本期不展示封面图，也不留图片占位。</p>
 */
import { $, $t } from '../../../canvas/i18n';
import { IconHeart, IconPlayerPlay, IconThumbUp } from '@tabler/icons-react';
import { SKILL_VISIBILITY, type SkillMarketCharge, type SkillMarketItem } from './skillMarketTypes';
import {
  formatSkillCount,
  formatSkillDescriptionPlainText,
  resolveSkillLevelClass,
  resolveSkillLevelText,
  resolveSkillVisibilityClass,
  resolveSkillVisibilityText,
} from './skillMarketUi';

/** 组件参数 */
type SkillCardProps = {
  /** 技能列表项 */
  item: SkillMarketItem;
  /** 计费信息（服务端优先，缺失时前端估算） */
  charge: SkillMarketCharge;
  /** 是否选中 */
  selected: boolean;
  /** 选择回调 */
  onSelect: (item: SkillMarketItem) => void;
  /** 收藏/取消收藏 */
  onToggleFavorite: (item: SkillMarketItem) => void;
  /** 点赞/取消点赞 */
  onToggleLike: (item: SkillMarketItem) => void;
  /** 收藏请求进行中（防重复点击） */
  favoritePending: boolean;
  /** 点赞请求进行中（防重复点击） */
  likePending: boolean;
};

/**
 * 渲染技能卡片。
 *
 * @param props 组件参数
 * @returns 卡片
 */
export function SkillCard({
  item,
  charge,
  selected,
  onSelect,
  onToggleFavorite,
  onToggleLike,
  favoritePending,
  likePending,
}: SkillCardProps): JSX.Element {
  const cardClassName = selected
    ? 'tc-skill-market__card tc-skill-market__card--selected'
    : 'tc-skill-market__card';
  // 自己的收费技能：对其他用户仍标价，自己使用免费；展示标价而不是 0
  const ownPublishedPrice = item.mine && item.creditPrice > 0;
  const priceText = charge.free
    ? (ownPublishedPrice ? $t('{{credit}} 积分', { credit: item.creditPrice }) : $('免费'))
    : $t('{{credit}} 积分', { credit: charge.totalCredit });
  const priceClass = charge.free && !ownPublishedPrice
    ? 'tc-skill-market__badge tc-skill-market__badge--free'
    : 'tc-skill-market__badge tc-skill-market__badge--paid';
  const priceTitle = ownPublishedPrice
    ? $t('自己使用免费；该技能对其他用户标价 {{credit}} 积分', { credit: item.creditPrice })
    : charge.estimated
      ? $('市场接口未返回实付积分，当前按技能单价展示；最终以服务端结算为准')
      : priceText;
  const summary = formatSkillDescriptionPlainText(item.description);
  return (
    <div
      className={cardClassName}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={$t('查看技能：{{name}}', { name: item.name })}
      onClick={() => onSelect(item)}
      onKeyDown={(event) => {
        // 只响应卡片本体；心形/点赞按钮的按键事件不重复触发选中
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(item);
        }
      }}
      data-skill-key={item.skillKey}
    >
      <span className="tc-skill-market__card-top">
        <span className={resolveSkillLevelClass(item)}>{resolveSkillLevelText(item)}</span>
        <span className="tc-skill-market__card-badges-right">
          {item.mine ? (
            <span className={resolveSkillVisibilityClass(item)}>
              {resolveSkillVisibilityText(item)}
            </span>
          ) : null}
          <span className={priceClass} title={priceTitle}>{priceText}</span>
        </span>
      </span>
      <span className="tc-skill-market__card-name">{item.name}</span>
      <span className="tc-skill-market__card-desc">{summary || $('暂无说明')}</span>
      <span className="tc-skill-market__card-meta">
        <span className="tc-skill-market__card-chip tc-skill-market__card-chip--category">
          {$(item.categoryLabel)}
        </span>
        {item.tags.length > 0 ? (
          <span className="tc-skill-market__card-chip">{item.tags[0]}</span>
        ) : null}
      </span>
      <span className="tc-skill-market__card-social">
        <span
          className="tc-skill-market__card-stat"
          title={$t('已使用 {{count}} 次', { count: item.useCount })}
        >
          <IconPlayerPlay className="tc-skill-market__card-stat-icon" size={10} />
          <span className="tc-skill-market__card-stat-num">{formatSkillCount(item.useCount)}</span>
        </span>
        <button
          type="button"
          className={item.favorited
            ? 'tc-skill-market__card-action tc-skill-market__card-action--favorite tc-skill-market__card-action--active'
            : 'tc-skill-market__card-action tc-skill-market__card-action--favorite'}
          aria-pressed={item.favorited}
          aria-label={item.favorited ? $('取消收藏') : $('收藏')}
          title={$t('收藏 {{count}}', { count: item.favoriteCount })}
          disabled={favoritePending}
          onClick={(event) => {
            // 阻止冒泡，避免点收藏时触发卡片选中
            event.stopPropagation();
            onToggleFavorite(item);
          }}
        >
          <IconHeart
            className="tc-skill-market__card-action-icon"
            size={11}
            fill={item.favorited ? 'currentColor' : 'none'}
          />
          <span className="tc-skill-market__card-action-num">{formatSkillCount(item.favoriteCount)}</span>
        </button>
        <button
          type="button"
          className={item.liked
            ? 'tc-skill-market__card-action tc-skill-market__card-action--like tc-skill-market__card-action--active'
            : 'tc-skill-market__card-action tc-skill-market__card-action--like'}
          aria-pressed={item.liked}
          aria-label={item.liked ? $('取消点赞') : $('点赞')}
          title={$t('点赞 {{count}}', { count: item.likeCount })}
          disabled={likePending}
          onClick={(event) => {
            event.stopPropagation();
            onToggleLike(item);
          }}
        >
          <IconThumbUp
            className="tc-skill-market__card-action-icon"
            size={11}
            fill={item.liked ? 'currentColor' : 'none'}
          />
          <span className="tc-skill-market__card-action-num">{formatSkillCount(item.likeCount)}</span>
        </button>
      </span>
    </div>
  );
}
