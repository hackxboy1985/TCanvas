/**
 * 作者收益明细弹层（「自有」Tab 顶部入口）。
 *
 * <p>复刻 SKILL 超市弹层风格，覆盖在超市弹层之上，不叠第二层 Mantine Modal：
 * 顶部展示总条数与合计积分，中部为分页表格（时间/技能/收益积分/来源用户ID/
 * 会话ID（截断）/剧集），底部翻页；含 loading / 空态 / 失败重试。
 * 数据只来自后端 SKILL_INCOME，仅当前用户自己的收益。</p>
 */
import React from 'react';
import { Loader } from '@mantine/core';
import {
  IconChevronLeft,
  IconChevronRight,
  IconInfoCircle,
  IconRefresh,
  IconWallet,
  IconX,
} from '@tabler/icons-react';
import { $, $t } from '../../../canvas/i18n';
import { fetchSkillMarketIncome, resolveSkillMarketError } from './skillMarketApi';
import { SKILL_INCOME_PAGE_SIZE, type SkillIncomeItem } from './skillMarketTypes';
import { formatSkillUpdateTime } from './skillMarketUi';

/** 组件参数 */
type SkillIncomePanelProps = {
  /** 关闭收益明细 */
  onClose: () => void;
};

/**
 * 渲染收益明细弹层。
 *
 * <p>调用方按需挂载（incomeOpened 为真时才渲染），因此组件内部页码从 1 开始、
 * 打开即自动拉取第一页。</p>
 *
 * @param props 组件参数
 * @returns 收益明细弹层
 */
export function SkillIncomePanel({ onClose }: SkillIncomePanelProps): JSX.Element {
  const [items, setItems] = React.useState<SkillIncomeItem[]>([]);
  const [total, setTotal] = React.useState<number>(0);
  const [totalAmount, setTotalAmount] = React.useState<number>(0);
  const [pageNum, setPageNum] = React.useState<number>(1);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [error, setError] = React.useState<string>('');
  const [reloadToken, setReloadToken] = React.useState<number>(0);

  // 拉取当前页；切页/重试/重新打开都会重新请求
  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    fetchSkillMarketIncome({ pageNum, pageSize: SKILL_INCOME_PAGE_SIZE })
      .then((page) => {
        if (cancelled) return;
        setItems(page.items);
        setTotal(page.total);
        setTotalAmount(page.totalAmount);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setItems([]);
        setError(resolveSkillMarketError(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [pageNum, reloadToken]);

  const totalPages = Math.max(1, Math.ceil(total / SKILL_INCOME_PAGE_SIZE));
  const canPrev = pageNum > 1 && !loading;
  const canNext = pageNum < totalPages && !loading;

  return (
    <div className="tc-skill-market__income-layer" role="presentation">
      <div
        className="tc-skill-market__income-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tc-skill-market-income-title"
      >
        <header className="tc-skill-market__income-head">
          <span className="tc-skill-market__income-logo" aria-hidden="true">
            <IconWallet className="tc-skill-market__income-logo-icon" size={16} />
          </span>
          <div className="tc-skill-market__income-head-copy">
            <h2 className="tc-skill-market__income-title" id="tc-skill-market-income-title">
              {$('收益明细')}
            </h2>
            <p className="tc-skill-market__income-sub">
              {$('技能被其他用户使用后获得的积分，仅展示你自己的收益')}
            </p>
          </div>
          <button
            type="button"
            className="tc-skill-market__head-icon"
            aria-label={$('关闭收益明细')}
            onClick={onClose}
          >
            <IconX className="tc-skill-market__head-icon-svg" size={16} />
          </button>
        </header>

        <div className="tc-skill-market__income-summary">
          <span className="tc-skill-market__income-summary-item">
            {$('总条数')}
            <strong className="tc-skill-market__income-summary-value">{total}</strong>
          </span>
          <span className="tc-skill-market__income-summary-sep" aria-hidden="true" />
          <span className="tc-skill-market__income-summary-item">
            {$('合计积分')}
            <strong className="tc-skill-market__income-summary-value tc-skill-market__income-summary-value--amount">
              {totalAmount}
            </strong>
          </span>
        </div>

        <div className="tc-skill-market__income-body">
          {loading ? (
            <div className="tc-skill-market__income-state">
              <Loader className="tc-skill-market__loader" size="sm" color="blue" />
              <span className="tc-skill-market__income-state-text">{$('加载收益明细…')}</span>
            </div>
          ) : error ? (
            <div className="tc-skill-market__income-state tc-skill-market__income-state--error">
              <IconInfoCircle className="tc-skill-market__income-state-icon" size={20} />
              <span className="tc-skill-market__income-state-title">{$('收益明细加载失败')}</span>
              <span className="tc-skill-market__income-state-text">{error}</span>
              <button
                type="button"
                className="tc-skill-market__btn"
                onClick={() => setReloadToken((prev) => prev + 1)}
              >
                <IconRefresh className="tc-skill-market__btn-icon" size={14} />
                {$('重试')}
              </button>
            </div>
          ) : items.length === 0 ? (
            <div className="tc-skill-market__income-state">
              <span className="tc-skill-market__empty-icon">
                <IconWallet className="tc-skill-market__empty-icon-svg" size={20} />
              </span>
              <span className="tc-skill-market__income-state-title">{$('还没有收益记录')}</span>
              <span className="tc-skill-market__income-state-text">
                {$('把技能公开到市场，其他用户使用后就会在这里产生收益。')}
              </span>
            </div>
          ) : (
            <div className="tc-skill-market__income-table-wrap">
              <table className="tc-skill-market__income-table">
                <thead>
                  <tr>
                    <th className="tc-skill-market__income-th">{$('时间')}</th>
                    <th className="tc-skill-market__income-th">{$('技能')}</th>
                    <th className="tc-skill-market__income-th tc-skill-market__income-th--num">{$('收益积分')}</th>
                    <th className="tc-skill-market__income-th tc-skill-market__income-th--id">{$('来源用户ID')}</th>
                    <th className="tc-skill-market__income-th">{$('会话ID')}</th>
                    <th className="tc-skill-market__income-th tc-skill-market__income-th--episode">{$('剧集')}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((row) => (
                    <tr className="tc-skill-market__income-row" key={row.id}>
                      <td className="tc-skill-market__income-td tc-skill-market__income-td--time">
                        {formatSkillUpdateTime(row.createTime)}
                      </td>
                      <td className="tc-skill-market__income-td" title={row.skillName || ''}>
                        <span className="tc-skill-market__income-ellipsis">
                          {row.skillName || '—'}
                        </span>
                      </td>
                      <td className="tc-skill-market__income-td tc-skill-market__income-td--num">
                        <span className="tc-skill-market__income-amount">
                          {row.amount > 0 ? '+' + row.amount : String(row.amount)}
                        </span>
                      </td>
                      <td className="tc-skill-market__income-td tc-skill-market__income-td--mono">
                        {row.fromUserId > 0 ? row.fromUserId : '—'}
                      </td>
                      <td className="tc-skill-market__income-td tc-skill-market__income-td--session">
                        <span
                          className="tc-skill-market__income-ellipsis"
                          title={row.sessionId || ''}
                        >
                          {row.sessionId || '—'}
                        </span>
                      </td>
                      <td className="tc-skill-market__income-td tc-skill-market__income-td--episode">
                        {row.episodeNum > 0
                          ? $t('第 {{num}} 集', { num: row.episodeNum })
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {!loading && !error && total > 0 ? (
          <footer className="tc-skill-market__income-foot">
            <span className="tc-skill-market__income-page-text">
              {$t('第 {{page}} / {{pages}} 页', { page: pageNum, pages: totalPages })}
            </span>
            <div className="tc-skill-market__income-page-actions">
              <button
                type="button"
                className="tc-skill-market__btn tc-skill-market__income-page-btn"
                disabled={!canPrev}
                onClick={() => setPageNum((prev) => Math.max(1, prev - 1))}
              >
                <IconChevronLeft className="tc-skill-market__btn-icon" size={14} />
                {$('上一页')}
              </button>
              <button
                type="button"
                className="tc-skill-market__btn tc-skill-market__income-page-btn"
                disabled={!canNext}
                onClick={() => setPageNum((prev) => prev + 1)}
              >
                {$('下一页')}
                <IconChevronRight className="tc-skill-market__btn-icon" size={14} />
              </button>
            </div>
          </footer>
        ) : null}
      </div>
    </div>
  );
}
