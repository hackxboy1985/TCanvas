/**
 * SKILL 超市弹层。
 *
 * <p>视觉与交互以 doc/canvas-agent/mockups/skill-market-public.html 为准：
 * 约 1280px 宽，公开/自有/收藏 3 个 Tab，关键词/分类/标签筛选 + 默认/使用/收藏/点赞排序，
 * 左侧 150px 卡片网格，右侧 400px 详情；新建/编辑在同一弹层内切换视图，不叠第二层 Modal。
 * 收藏/点赞为乐观更新（失败回滚并提示）；自有 Tab 顶部可打开收益明细弹层。</p>
 *
 * <p>「使用」复用 AiChatDialog 的 lensActiveSkill/skillKey 流程，不新增聊天请求字段；
 * 收费技能在本会话首次使用前二次确认，确认状态按 sessionId + skillId 存 sessionStorage
 * （见 skill-market-billing-design.md §7.5）。</p>
 */
import React from 'react';
import { ActionIcon, Modal, Tooltip } from '@mantine/core';
import {
  IconArrowLeft,
  IconBuildingStore,
  IconChevronDown,
  IconInfoCircle,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconWallet,
  IconX,
} from '@tabler/icons-react';
import { $, $t } from '../../../canvas/i18n';
import { useCanvasLanguage } from '../../../canvas/i18n/useCanvasLanguage';
import { getLensChatSessionId } from '../../../api/lensAgentChat';
import {
  createSkillMarketSkill,
  deleteSkillMarketSkill,
  fetchSkillMarketBillingHints,
  fetchSkillMarketDetail,
  fetchSkillMarketPage,
  resolveSkillMarketError,
  toggleSkillMarketFavorite,
  toggleSkillMarketLike,
  updateSkillMarketSkill,
} from './skillMarketApi';
import { SkillCard } from './SkillCard';
import { SkillDetailPanel } from './SkillDetailPanel';
import { SkillEditor } from './SkillEditor';
import { SkillIncomePanel } from './SkillIncomePanel';
import {
  SKILL_CATEGORY_OPTIONS,
  SKILL_MARKET_KEYWORD_MAX_LENGTH,
  SKILL_MARKET_PAGE_SIZE,
  SKILL_MARKET_SCOPE,
  SKILL_MARKET_SEARCH_DEBOUNCE_MS,
  SKILL_MARKET_SCOPES,
  SKILL_MARKET_SORT,
  SKILL_MARKET_SORT_OPTIONS,
  resolveSkillCharge,
  type SkillEditorValues,
  type SkillMarketBillingHintMap,
  type SkillMarketCharge,
  type SkillMarketDetail,
  type SkillMarketItem,
  type SkillMarketScope,
  type SkillMarketSavePayload,
  type SkillMarketSort,
} from './skillMarketTypes';
import { patchSkillSocialCounts } from './skillMarketUi';

/** 收费技能会话内确认状态前缀（sessionId + skillId） */
const SKILL_BILLING_ACK_PREFIX = 'lensSkillBillingAck';

/** 组件参数 */
export type LensSkillMarketModalProps = {
  /** 是否打开 */
  opened: boolean;
  /** 关闭弹层 */
  onClose: () => void;
  /** 使用技能（父组件写入 lensActiveSkill） */
  onUse: (item: SkillMarketItem) => void;
  /** 删除技能（父组件清理当前技能） */
  onDeleted: (skillKey: string) => void;
  /** 是否禁用「使用」（对话发送中） */
  useDisabled?: boolean;
};

/** 确认弹层状态 */
type ConfirmState =
  | { kind: 'use'; item: SkillMarketItem; charge: SkillMarketCharge }
  | { kind: 'delete'; item: SkillMarketDetail }
  | null;

/** 编辑视图来源 */
type EditorMode = 'create' | 'edit';

/**
 * 构造收费技能会话内确认 key。
 *
 * @param skillId 技能主键
 * @returns sessionStorage key
 */
function buildBillingAckKey(skillId: number): string {
  return SKILL_BILLING_ACK_PREFIX + ':' + getLensChatSessionId() + ':' + skillId;
}

/**
 * 读取本会话是否已确认过该技能扣费。
 *
 * @param skillId 技能主键
 * @returns true=本会话已确认
 */
function hasBillingAck(skillId: number): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.sessionStorage.getItem(buildBillingAckKey(skillId)) === '1';
  } catch {
    // 隐私模式禁用 sessionStorage：退化为每次都确认，不影响扣费金额
    return false;
  }
}

/**
 * 记录本会话已确认该技能扣费。
 *
 * @param skillId 技能主键
 */
function markBillingAck(skillId: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(buildBillingAckKey(skillId), '1');
  } catch {
    // 写入失败只会导致下次多确认一次，不影响服务端扣费
  }
}

/**
 * 渲染 SKILL 超市弹层。
 *
 * @param props 组件参数
 * @returns 弹层
 */
export function LensSkillMarketModal({
  opened,
  onClose,
  onUse,
  onDeleted,
  useDisabled = false,
}: LensSkillMarketModalProps): JSX.Element {
  // 订阅画布语言：切换语言后弹层内所有 $()/$t() 文案立即重渲染，无需刷新页面
  useCanvasLanguage();
  const [scope, setScope] = React.useState<SkillMarketScope>(SKILL_MARKET_SCOPE.PUBLIC);
  const [keywordInput, setKeywordInput] = React.useState<string>('');
  const [keyword, setKeyword] = React.useState<string>('');
  const [categoryCode, setCategoryCode] = React.useState<string>('');
  const [tag, setTag] = React.useState<string>('');
  const [sortBy, setSortBy] = React.useState<SkillMarketSort>(SKILL_MARKET_SORT.DEFAULT);
  const [items, setItems] = React.useState<SkillMarketItem[]>([]);
  const [total, setTotal] = React.useState<number>(0);
  const [pageNum, setPageNum] = React.useState<number>(1);
  const [hasMore, setHasMore] = React.useState<boolean>(false);
  const [listLoading, setListLoading] = React.useState<boolean>(false);
  const [listLoadingMore, setListLoadingMore] = React.useState<boolean>(false);
  const [listError, setListError] = React.useState<string>('');
  const [counts, setCounts] = React.useState<Record<SkillMarketScope, number | null>>({
    [SKILL_MARKET_SCOPE.PUBLIC]: null,
    [SKILL_MARKET_SCOPE.MINE]: null,
    [SKILL_MARKET_SCOPE.FAVORITE]: null,
  });
  const [tagPool, setTagPool] = React.useState<string[]>([]);
  const [selectedId, setSelectedId] = React.useState<number | null>(null);
  const [detail, setDetail] = React.useState<SkillMarketDetail | null>(null);
  const [detailLoading, setDetailLoading] = React.useState<boolean>(false);
  const [detailError, setDetailError] = React.useState<string>('');
  const [billingHints, setBillingHints] = React.useState<SkillMarketBillingHintMap>({});
  const [view, setView] = React.useState<'browse' | 'editor'>('browse');
  const [editorMode, setEditorMode] = React.useState<EditorMode>('create');
  const [editingId, setEditingId] = React.useState<number | null>(null);
  const [saving, setSaving] = React.useState<boolean>(false);
  const [saveError, setSaveError] = React.useState<string>('');
  const [deleting, setDeleting] = React.useState<boolean>(false);
  const [confirmState, setConfirmState] = React.useState<ConfirmState>(null);
  // 弹层内提示：toast 的 z-index(2000) 低于弹层(3200)，必须用内联提示保证用户能看到
  const [notice, setNotice] = React.useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [reloadToken, setReloadToken] = React.useState<number>(0);
  const [detailReloadToken, setDetailReloadToken] = React.useState<number>(0);
  // 收藏/点赞请求锁（key=favorite:12 / like:12），请求中禁用按钮防重复提交
  const [socialPending, setSocialPending] = React.useState<Record<string, boolean>>({});
  // 收益明细弹层（自有 Tab 顶部入口）
  const [incomeOpened, setIncomeOpened] = React.useState<boolean>(false);

  /** 列表请求序号：快速切换筛选时丢弃过期响应 */
  const listRequestRef = React.useRef<number>(0);
  /** 详情请求序号 */
  const detailRequestRef = React.useRef<number>(0);
  /** 加载更多并发锁 */
  const loadingMoreRef = React.useRef<boolean>(false);
  /** 收藏/点赞同步锁：state 更新是异步的，用 ref 保证同一按钮不会被连点两次 */
  const socialPendingRef = React.useRef<Set<string>>(new Set());

  // 打开弹层：重置筛选与视图，保证每次进入都是干净状态
  React.useEffect(() => {
    if (!opened) return;
    setScope(SKILL_MARKET_SCOPE.PUBLIC);
    setKeywordInput('');
    setKeyword('');
    setCategoryCode('');
    setTag('');
    setSortBy(SKILL_MARKET_SORT.DEFAULT);
    setItems([]);
    setTotal(0);
    setPageNum(1);
    setHasMore(false);
    setListError('');
    setTagPool([]);
    setSelectedId(null);
    setDetail(null);
    setDetailError('');
    setView('browse');
    setEditorMode('create');
    setEditingId(null);
    setSaveError('');
    setConfirmState(null);
    setNotice(null);
    setIncomeOpened(false);
    socialPendingRef.current = new Set();
    setSocialPending({});
    setReloadToken((prev) => prev + 1);
  }, [opened]);

  // 关键词防抖 300ms
  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      setKeyword(keywordInput.trim());
    }, SKILL_MARKET_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [keywordInput]);

  // 打开时读取能力菜单计费信息（市场接口未返回 totalCredit/free，用于补齐展示）
  React.useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    void fetchSkillMarketBillingHints().then((hints) => {
      if (!cancelled) setBillingHints(hints);
    });
    return () => { cancelled = true; };
  }, [opened]);

  // 刷新三个 Tab 的数量（各取 1 条，仅用 total）
  const refreshCounts = React.useCallback(async (): Promise<void> => {
    const results = await Promise.allSettled(
      SKILL_MARKET_SCOPES.map((targetScope) => fetchSkillMarketPage({
        scope: targetScope,
        pageNum: 1,
        pageSize: 1,
      })),
    );
    const next = {} as Record<SkillMarketScope, number | null>;
    SKILL_MARKET_SCOPES.forEach((targetScope, index) => {
      const result = results[index];
      next[targetScope] = result.status === 'fulfilled' ? result.value.total : null;
    });
    setCounts(next);
  }, []);

  React.useEffect(() => {
    if (!opened) return;
    void refreshCounts();
  }, [opened, reloadToken, refreshCounts]);

  /**
   * 加载列表页。
   *
   * @param targetPage 目标页码
   * @param append     是否追加（加载更多）
   */
  const loadPage = React.useCallback(async (targetPage: number, append: boolean): Promise<void> => {
    if (append && loadingMoreRef.current) return;
    const requestId = listRequestRef.current + 1;
    listRequestRef.current = requestId;
    if (append) {
      loadingMoreRef.current = true;
      setListLoadingMore(true);
    } else {
      // 新的首屏加载一定解除「加载更多」锁，避免筛选切换时旧请求失效导致锁一直不释放
      loadingMoreRef.current = false;
      setListLoadingMore(false);
      setListLoading(true);
      setListError('');
    }
    try {
      const page = await fetchSkillMarketPage({
        scope,
        sortBy,
        keyword,
        categoryCode,
        tag,
        pageNum: targetPage,
        pageSize: SKILL_MARKET_PAGE_SIZE,
      });
      if (requestId !== listRequestRef.current) return;
      setItems((prev) => {
        if (!append) return page.items;
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setTotal(page.total);
      setPageNum(page.pageNum);
      setHasMore(page.pageNum * page.pageSize < page.total);
      setTagPool((prev) => {
        const next = [...prev];
        page.items.forEach((item) => {
          item.tags.forEach((itemTag) => {
            if (next.indexOf(itemTag) === -1) next.push(itemTag);
          });
        });
        return next.slice(0, 24);
      });
      if (!append) {
        setSelectedId((prev) => (
          prev !== null && page.items.some((item) => item.id === prev)
            ? prev
            : (page.items.length > 0 ? page.items[0].id : null)
        ));
      }
    } catch (error) {
      if (requestId !== listRequestRef.current) return;
      const message = resolveSkillMarketError(error);
      if (append) {
        setNotice({ type: 'error', text: $t('加载更多技能失败：{{message}}', { message }) });
      } else {
        setListError(message);
        setItems([]);
        setTotal(0);
        setHasMore(false);
      }
    } finally {
      if (requestId === listRequestRef.current) {
        setListLoading(false);
        setListLoadingMore(false);
        loadingMoreRef.current = false;
      }
    }
  }, [scope, sortBy, keyword, categoryCode, tag]);

  // 筛选/范围/刷新令牌变化：拉第一页
  React.useEffect(() => {
    if (!opened) return;
    void loadPage(1, false);
  }, [opened, loadPage, reloadToken]);

  // 选中项变化：加载详情
  React.useEffect(() => {
    if (!opened) return;
    if (selectedId === null) {
      setDetail(null);
      setDetailError('');
      setDetailLoading(false);
      return;
    }
    const requestId = detailRequestRef.current + 1;
    detailRequestRef.current = requestId;
    setDetailLoading(true);
    setDetailError('');
    void fetchSkillMarketDetail(selectedId).then((result) => {
      if (requestId !== detailRequestRef.current) return;
      setDetail(result);
    }).catch((error: unknown) => {
      if (requestId !== detailRequestRef.current) return;
      setDetailError(resolveSkillMarketError(error));
      setDetail(null);
    }).finally(() => {
      if (requestId === detailRequestRef.current) setDetailLoading(false);
    });
  }, [opened, selectedId, detailReloadToken]);

  const selectedCharge = detail ? resolveSkillCharge(detail, billingHints) : null;

  // 弹层内提示 3.2s 自动消失
  React.useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // ESC 分层关闭：确认框 > 编辑表单 > 整个弹层。
  // 用 document 捕获阶段监听而不是根节点 onKeyDown，避免焦点在保存后落回 body 时失效。
  React.useEffect(() => {
    if (!opened) return;
    const handleEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (saving || deleting) return;
      event.preventDefault();
      event.stopPropagation();
      // 收益明细在最上层：先关它，不影响超市弹层
      if (incomeOpened) {
        setIncomeOpened(false);
        return;
      }
      if (confirmState) {
        setConfirmState(null);
        return;
      }
      if (view === 'editor') {
        setView('browse');
        setSaveError('');
        return;
      }
      setConfirmState(null);
      setView('browse');
      onClose();
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [opened, confirmState, view, saving, deleting, incomeOpened, onClose]);

  // 标签筛选项：已选标签始终保留，其余取前 14 个
  const tagOptions = React.useMemo(() => {
    const base = tag ? [tag, ...tagPool.filter((item) => item !== tag)] : tagPool;
    return base.slice(0, 14);
  }, [tag, tagPool]);

  const hasActiveFilter = Boolean(keyword || categoryCode || tag);

  /**
   * 清空筛选。
   */
  const clearFilters = (): void => {
    setKeywordInput('');
    setKeyword('');
    setCategoryCode('');
    setTag('');
  };

  /**
   * 点击「使用」：收费技能本会话首次使用先二次确认。
   *
   * @param item 技能
   */
  const handleUseRequest = (item: SkillMarketItem): void => {
    if (useDisabled) return;
    const charge = resolveSkillCharge(item, billingHints);
    if (charge.totalCredit > 0 && !hasBillingAck(item.id)) {
      setConfirmState({ kind: 'use', item, charge });
      return;
    }
    commitUse(item, charge);
  };

  /**
   * 确认后真正启用技能。
   *
   * @param item   技能
   * @param charge 计费信息
   */
  const commitUse = (item: SkillMarketItem, charge: SkillMarketCharge): void => {
    if (charge.totalCredit > 0) markBillingAck(item.id);
    setConfirmState(null);
    onUse(item);
    onClose();
  };

  /**
   * 收藏/点赞请求锁 key。
   *
   * @param kind favorite=收藏，like=点赞
   * @param id   技能主键
   * @returns 锁 key
   */
  const socialKeyOf = (kind: 'favorite' | 'like', id: number): string => kind + ':' + id;

  /**
   * 给列表与详情同时打收藏/点赞补丁（乐观更新与失败回滚复用）。
   *
   * @param id          技能主键
   * @param kind        favorite=收藏，like=点赞
   * @param active      目标状态
   * @param serverCount 服务端计数；null=未返回，按 +/-1 推算
   */
  const applySocialCounts = React.useCallback((
    id: number,
    kind: 'favorite' | 'like',
    active: boolean,
    serverCount: number | null,
  ): void => {
    setItems((prev) => prev.map((row) => (
      row.id === id ? patchSkillSocialCounts(row, kind, active, serverCount) : row
    )));
    // 详情在列表项基础上多了 content/createTime 等字段，用展开保留详情专有字段
    setDetail((prev) => (
      prev && prev.id === id
        ? { ...prev, ...patchSkillSocialCounts(prev, kind, active, serverCount) }
        : prev
    ));
  }, []);

  /**
   * 切换收藏状态：先乐观更新，失败回滚并提示；请求中锁定防重复点击。
   *
   * @param item 技能
   */
  const handleToggleFavorite = async (item: SkillMarketItem): Promise<void> => {
    const key = socialKeyOf('favorite', item.id);
    if (socialPendingRef.current.has(key)) return;
    socialPendingRef.current.add(key);
    setSocialPending((prev) => ({ ...prev, [key]: true }));
    const active = !item.favorited;
    const previousFavorited = item.favorited;
    const previousCount = item.favoriteCount;
    applySocialCounts(item.id, 'favorite', active, null);
    try {
      const result = await toggleSkillMarketFavorite(item.id, active);
      applySocialCounts(item.id, 'favorite', result.active, result.count);
      if (scope === SKILL_MARKET_SCOPE.FAVORITE && !result.active) {
        // 收藏 Tab 里取消收藏后，卡片应从当前列表移除
        setItems((prev) => prev.filter((row) => row.id !== item.id));
        setTotal((prev) => Math.max(0, prev - 1));
        setSelectedId((prev) => (prev === item.id ? null : prev));
        setDetail((prev) => (prev && prev.id === item.id ? null : prev));
      }
      setCounts((prev) => {
        const current = prev[SKILL_MARKET_SCOPE.FAVORITE];
        if (current === null) return prev;
        return {
          ...prev,
          [SKILL_MARKET_SCOPE.FAVORITE]: Math.max(0, current + (result.active ? 1 : -1)),
        };
      });
      setNotice({ type: 'success', text: result.active ? $('已收藏') : $('已取消收藏') });
    } catch (error) {
      // 回滚到点击前的状态与计数
      applySocialCounts(item.id, 'favorite', previousFavorited, previousCount);
      setNotice({
        type: 'error',
        text: $t('收藏操作失败：{{message}}', { message: resolveSkillMarketError(error) }),
      });
    } finally {
      socialPendingRef.current.delete(key);
      setSocialPending((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  /**
   * 切换点赞状态：先乐观更新，失败回滚并提示；请求中锁定防重复点击。
   *
   * @param item 技能
   */
  const handleToggleLike = async (item: SkillMarketItem): Promise<void> => {
    const key = socialKeyOf('like', item.id);
    if (socialPendingRef.current.has(key)) return;
    socialPendingRef.current.add(key);
    setSocialPending((prev) => ({ ...prev, [key]: true }));
    const active = !item.liked;
    const previousLiked = item.liked;
    const previousCount = item.likeCount;
    applySocialCounts(item.id, 'like', active, null);
    try {
      const result = await toggleSkillMarketLike(item.id, active);
      applySocialCounts(item.id, 'like', result.active, result.count);
      setNotice({ type: 'success', text: result.active ? $('已点赞') : $('已取消点赞') });
    } catch (error) {
      applySocialCounts(item.id, 'like', previousLiked, previousCount);
      setNotice({
        type: 'error',
        text: $t('点赞操作失败：{{message}}', { message: resolveSkillMarketError(error) }),
      });
    } finally {
      socialPendingRef.current.delete(key);
      setSocialPending((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  /**
   * 点击删除：先二次确认。
   *
   * @param item 详情
   */
  const handleDeleteRequest = (item: SkillMarketDetail): void => {
    setConfirmState({ kind: 'delete', item });
  };

  /**
   * 确认删除。
   *
   * @param item 详情
   */
  const confirmDelete = async (item: SkillMarketDetail): Promise<void> => {
    setDeleting(true);
    try {
      const message = await deleteSkillMarketSkill(item.id);
      setNotice({ type: 'success', text: message || $t('已删除技能：{{name}}', { name: item.name }) });
      setConfirmState(null);
      setItems((prev) => prev.filter((row) => row.id !== item.id));
      setSelectedId(null);
      setDetail(null);
      setDetailError('');
      onDeleted(item.skillKey);
      setReloadToken((prev) => prev + 1);
      await refreshCounts();
    } catch (error) {
      setNotice({ type: 'error', text: $t('删除技能失败：{{message}}', { message: resolveSkillMarketError(error) }) });
    } finally {
      setDeleting(false);
    }
  };

  /**
   * 打开新建表单。
   */
  const openCreateEditor = (): void => {
    setEditorMode('create');
    setEditingId(null);
    setSaveError('');
    setView('editor');
  };

  /**
   * 打开编辑表单；正文缺失时显式拒绝，避免保存覆盖正文。
   *
   * @param item 详情
   */
  const openEditEditor = (item: SkillMarketDetail): void => {
    if (!item.canEdit) {
      setNotice({ type: 'error', text: $('无权编辑该技能') });
      return;
    }
    if (item.content === null) {
      setNotice({ type: 'error', text: $('后端未返回技能正文，无法安全编辑；请刷新后重试') });
      return;
    }
    setEditorMode('edit');
    setEditingId(item.id);
    setSaveError('');
    setView('editor');
  };

  /**
   * 取消编辑，回到浏览视图。
   */
  const cancelEditor = (): void => {
    if (saving) return;
    setView('browse');
    setSaveError('');
  };

  /**
   * 保存新建/编辑。
   *
   * @param values 表单值
   */
  const handleSave = async (values: SkillEditorValues): Promise<void> => {
    if (saving) return;
    const payload: SkillMarketSavePayload = {
      name: values.name,
      description: values.description,
      content: values.content,
      visible: values.visible,
      creditPrice: values.creditPrice,
      categoryCode: values.categoryCode,
      tags: values.tags.join(','),
      coverUrl: values.coverUrl,
    };
    setSaving(true);
    setSaveError('');
    try {
      const result = editorMode === 'create'
        ? await createSkillMarketSkill(payload)
        : editingId === null
          ? null
          : await updateSkillMarketSkill(editingId, payload);
      if (!result) {
        setSaveError($('缺少要编辑的技能 ID，请返回列表重新选择'));
        return;
      }
      setNotice({ type: 'success', text: result.message || $('技能已保存') });
      setView('browse');
      // 保存后切到「自有」并清空筛选，确保新建/编辑后的技能一定出现在当前列表并选中
      setScope(SKILL_MARKET_SCOPE.MINE);
      setKeywordInput('');
      setKeyword('');
      setCategoryCode('');
      setTag('');
      if (result.item) {
        setSelectedId(result.item.id);
        setDetailReloadToken((prev) => prev + 1);
      }
      setReloadToken((prev) => prev + 1);
      await refreshCounts();
    } catch (error) {
      setSaveError(resolveSkillMarketError(error));
    } finally {
      setSaving(false);
    }
  };

  /**
   * 关闭弹层（保存/删除中禁止关闭，避免状态丢失）。
   */
  const handleClose = (): void => {
    if (saving || deleting) return;
    setConfirmState(null);
    setView('browse');
    onClose();
  };

  /**
   * 列表滚动到底部时追加下一页。
   *
   * @param event 滚动事件
   */
  const handleListScroll = (event: React.UIEvent<HTMLDivElement>): void => {
    if (!hasMore || listLoading || listLoadingMore || listError) return;
    const element = event.currentTarget;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < 120) {
      void loadPage(pageNum + 1, true);
    }
  };

  const listFootText = hasMore
    ? $t('共 {{total}} 个技能 · 已加载 {{loaded}} 个', { total, loaded: items.length })
    : $t('共 {{total}} 个技能', { total });
  const emptyTitle = hasActiveFilter
    ? '没有匹配的技能'
    : scope === SKILL_MARKET_SCOPE.FAVORITE
      ? '还没有收藏技能'
      : scope === SKILL_MARKET_SCOPE.MINE
        ? '你还没有创建 SKILL'
        : '超市暂时没有可用技能';
  const emptyDescription = hasActiveFilter
    ? '换个关键词、分类或标签试试；也可以新建一个自己的 SKILL。'
    : scope === SKILL_MARKET_SCOPE.FAVORITE
      ? '去公开/自有里看看吧，点击卡片上的心形即可收藏。'
      : scope === SKILL_MARKET_SCOPE.MINE
        ? '点击右上角「新建 SKILL」，把你的方法沉淀成可复用能力。'
        : '公开市场还没有技能，稍后再来看看。';

  return (
    <Modal
      opened={opened}
      onClose={handleClose}
      centered
      size="min(1280px, calc(100vw - 40px))"
      radius={14}
      padding={0}
      withCloseButton={false}
      zIndex={3200}
      closeOnClickOutside={!saving && !deleting && !confirmState && !incomeOpened}
      closeOnEscape={false}
      classNames={{
        content: 'tc-skill-market__modal-content',
        body: 'tc-skill-market__modal-body',
        overlay: 'tc-skill-market__modal-overlay',
      }}
      styles={{
        // 显式内联高度：Mantine Modal 自带样式会覆盖同名类里的 height，导致弹层变成内容高度
        content: { height: 'min(86vh, 820px)', maxHeight: 'calc(100vh - 40px)' },
      }}
    >
      <div className="tc-skill-market" data-testid="skill-market-modal">
        <header className="tc-skill-market__header">
          <div className="tc-skill-market__header-left">
            {view === 'editor' ? (
              <button
                type="button"
                className="tc-skill-market__head-icon"
                aria-label={$('返回技能列表')}
                onClick={cancelEditor}
                disabled={saving}
              >
                <IconArrowLeft className="tc-skill-market__head-icon-svg" size={16} />
              </button>
            ) : (
              <span className="tc-skill-market__logo" aria-hidden="true">
                <IconBuildingStore className="tc-skill-market__logo-icon" size={18} />
              </span>
            )}
            <div className="tc-skill-market__head-copy">
              <h1 className="tc-skill-market__title">
                {view === 'editor'
                  ? (editorMode === 'create' ? $('新建 SKILL') : $('编辑 SKILL'))
                  : $('SKILL 超市')}
              </h1>
              <p className="tc-skill-market__subtitle">
                {view === 'editor'
                  ? $('把方法沉淀为可复用能力；保存后经过内容安全审核才会进入市场')
                  : $('发现系统与社区技能，或把沉淀的方法变成可复用能力')}
              </p>
            </div>
          </div>
          <div className="tc-skill-market__header-actions">
            {view === 'browse' ? (
              <span className="tc-skill-market__head-stat">
                {$t('公开 {{publicCount}} · 自有 {{mineCount}} · 收藏 {{favoriteCount}}', {
                  publicCount: counts.PUBLIC === null ? '—' : counts.PUBLIC,
                  mineCount: counts.MINE === null ? '—' : counts.MINE,
                  favoriteCount: counts.FAVORITE === null ? '—' : counts.FAVORITE,
                })}
              </span>
            ) : null}
            <button
              type="button"
              className="tc-skill-market__head-icon"
              aria-label={$('关闭 SKILL 超市')}
              onClick={handleClose}
              disabled={saving || deleting}
            >
              <IconX className="tc-skill-market__head-icon-svg" size={16} />
            </button>
          </div>
        </header>

        {notice ? (
          <div
            className={notice.type === 'error'
              ? 'tc-skill-market__notice tc-skill-market__notice--error'
              : 'tc-skill-market__notice tc-skill-market__notice--success'}
            role="status"
            aria-live="polite"
          >
            {notice.text}
          </div>
        ) : null}

        {view === 'editor' ? (
          <SkillEditor
            key={editorMode === 'edit' && editingId !== null ? 'edit-' + editingId : 'create'}
            mode={editorMode}
            initial={editorMode === 'edit' ? detail : null}
            saving={saving}
            error={saveError}
            onCancel={cancelEditor}
            onSubmit={(values) => { void handleSave(values); }}
          />
        ) : (
          <div className="tc-skill-market__browse">
            <div className="tc-skill-market__tabs-row" role="tablist" aria-label={$('技能范围')}>
              <button
                type="button"
                role="tab"
                aria-selected={scope === SKILL_MARKET_SCOPE.PUBLIC}
                className={scope === SKILL_MARKET_SCOPE.PUBLIC ? 'tc-skill-market__tab tc-skill-market__tab--active' : 'tc-skill-market__tab'}
                onClick={() => setScope(SKILL_MARKET_SCOPE.PUBLIC)}
              >
                {$('公开')}
                <span className="tc-skill-market__tab-count">{counts.PUBLIC === null ? '—' : counts.PUBLIC}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === SKILL_MARKET_SCOPE.MINE}
                className={scope === SKILL_MARKET_SCOPE.MINE ? 'tc-skill-market__tab tc-skill-market__tab--active' : 'tc-skill-market__tab'}
                onClick={() => setScope(SKILL_MARKET_SCOPE.MINE)}
              >
                {$('自有')}
                <span className="tc-skill-market__tab-count">{counts.MINE === null ? '—' : counts.MINE}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === SKILL_MARKET_SCOPE.FAVORITE}
                className={scope === SKILL_MARKET_SCOPE.FAVORITE
                  ? 'tc-skill-market__tab tc-skill-market__tab--active'
                  : 'tc-skill-market__tab'}
                onClick={() => setScope(SKILL_MARKET_SCOPE.FAVORITE)}
              >
                {$('收藏')}
                <span className="tc-skill-market__tab-count">{counts.FAVORITE === null ? '—' : counts.FAVORITE}</span>
              </button>
              <span className="tc-skill-market__tabs-note">
                <IconInfoCircle className="tc-skill-market__tabs-note-icon" size={12} />
                {$('自己公开的技能也会出现在「公开」')}
              </span>
            </div>

            <div className="tc-skill-market__filters-row">
              <label className="tc-skill-market__search" htmlFor="tc-skill-market-search">
                <IconSearch className="tc-skill-market__search-icon" size={14} />
                <input
                  id="tc-skill-market-search"
                  className="tc-skill-market__search-input"
                  type="search"
                  autoComplete="off"
                  autoFocus
                  value={keywordInput}
                  maxLength={SKILL_MARKET_KEYWORD_MAX_LENGTH}
                  placeholder={$('搜索名称或说明')}
                  onChange={(event) => setKeywordInput(event.currentTarget.value)}
                />
              </label>
              <div className="tc-skill-market__select-wrap">
                <select
                  className="tc-skill-market__select"
                  aria-label={$('按分类筛选')}
                  value={categoryCode}
                  onChange={(event) => setCategoryCode(event.currentTarget.value)}
                >
                  <option className="tc-skill-market__option" value="">{$('全部分类')}</option>
                  {SKILL_CATEGORY_OPTIONS.map((option) => (
                    <option className="tc-skill-market__option" value={option.code} key={option.code}>
                      {$(option.label)}
                    </option>
                  ))}
                </select>
                <IconChevronDown className="tc-skill-market__select-icon" size={13} />
              </div>
              <div className="tc-skill-market__select-wrap tc-skill-market__select-wrap--sort">
                <select
                  className="tc-skill-market__select"
                  aria-label={$('排序方式')}
                  value={sortBy}
                  onChange={(event) => setSortBy(event.currentTarget.value as SkillMarketSort)}
                >
                  {SKILL_MARKET_SORT_OPTIONS.map((option) => (
                    <option className="tc-skill-market__option" value={option.value} key={option.value}>
                      {$(option.label)}
                    </option>
                  ))}
                </select>
                <IconChevronDown className="tc-skill-market__select-icon" size={13} />
              </div>
              <span className="tc-skill-market__filters-actions">
                {scope === SKILL_MARKET_SCOPE.MINE ? (
                  <button
                    type="button"
                    className="tc-skill-market__btn"
                    onClick={() => setIncomeOpened(true)}
                  >
                    <IconWallet className="tc-skill-market__btn-icon" size={14} />
                    {$('收益明细')}
                  </button>
                ) : null}
                <button type="button" className="tc-skill-market__btn tc-skill-market__btn--primary tc-skill-market__new-btn" onClick={openCreateEditor}>
                  <IconPlus className="tc-skill-market__btn-icon" size={14} />
                  {$('新建 SKILL')}
                </button>
              </span>
            </div>

            <div className="tc-skill-market__tags-row">
              <div className="tc-skill-market__tag-scroll" role="group" aria-label={$('按标签筛选')}>
                <button
                  type="button"
                  className={tag ? 'tc-skill-market__chip' : 'tc-skill-market__chip tc-skill-market__chip--active'}
                  onClick={() => setTag('')}
                >
                  {$('全部')}
                </button>
                {tagOptions.map((itemTag) => (
                  <button
                    type="button"
                    className={tag === itemTag
                      ? 'tc-skill-market__chip tc-skill-market__chip--active'
                      : 'tc-skill-market__chip'}
                    onClick={() => setTag(itemTag)}
                    key={itemTag}
                  >
                    {itemTag}
                  </button>
                ))}
              </div>
              <div className="tc-skill-market__tags-meta">
                <span className="tc-skill-market__result-count">{$t('共 {{total}} 个技能', { total })}</span>
                {hasActiveFilter ? (
                  <button type="button" className="tc-skill-market__clear-filters" onClick={clearFilters}>
                    {$('清空筛选')}
                  </button>
                ) : null}
              </div>
            </div>

            <div className="tc-skill-market__main">
              <div className="tc-skill-market__list">
                <div className="tc-skill-market__skill-scroll" onScroll={handleListScroll}>
                  {listError ? (
                    <div className="tc-skill-market__empty">
                      <span className="tc-skill-market__empty-icon">
                        <IconInfoCircle className="tc-skill-market__empty-icon-svg" size={20} />
                      </span>
                      <span className="tc-skill-market__empty-title">{$('技能超市加载失败')}</span>
                      <span className="tc-skill-market__empty-desc">{listError}</span>
                      <button type="button" className="tc-skill-market__btn" onClick={() => setReloadToken((prev) => prev + 1)}>
                        <IconRefresh className="tc-skill-market__btn-icon" size={14} />
                        {$('重试')}
                      </button>
                    </div>
                  ) : listLoading && items.length === 0 ? (
                    <div className="tc-skill-market__grid" aria-label={$('技能加载中')}>
                      {Array.from({ length: 8 }).map((_, index) => (
                        <span className="tc-skill-market__skeleton" key={index} />
                      ))}
                    </div>
                  ) : items.length === 0 ? (
                    <div className="tc-skill-market__empty">
                      <span className="tc-skill-market__empty-icon">
                        <IconSearch className="tc-skill-market__empty-icon-svg" size={20} />
                      </span>
                      <span className="tc-skill-market__empty-title">{$(emptyTitle)}</span>
                      <span className="tc-skill-market__empty-desc">{$(emptyDescription)}</span>
                      {hasActiveFilter ? (
                        <button type="button" className="tc-skill-market__btn" onClick={clearFilters}>
                          {$('清空筛选')}
                        </button>
                      ) : scope === SKILL_MARKET_SCOPE.MINE ? (
                        <button type="button" className="tc-skill-market__btn tc-skill-market__btn--primary" onClick={openCreateEditor}>
                          <IconPlus className="tc-skill-market__btn-icon" size={14} />
                          {$('新建 SKILL')}
                        </button>
                      ) : scope === SKILL_MARKET_SCOPE.FAVORITE ? (
                        <button
                          type="button"
                          className="tc-skill-market__btn tc-skill-market__btn--primary"
                          onClick={() => setScope(SKILL_MARKET_SCOPE.PUBLIC)}
                        >
                          {$('去公开看看')}
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <div className="tc-skill-market__grid" aria-label={$('技能列表')}>
                      {items.map((item) => (
                        <SkillCard
                          key={item.id}
                          item={item}
                          charge={resolveSkillCharge(item, billingHints)}
                          selected={selectedId === item.id}
                          onSelect={(next) => setSelectedId(next.id)}
                          onToggleFavorite={(next) => { void handleToggleFavorite(next); }}
                          onToggleLike={(next) => { void handleToggleLike(next); }}
                          favoritePending={Boolean(socialPending[socialKeyOf('favorite', item.id)])}
                          likePending={Boolean(socialPending[socialKeyOf('like', item.id)])}
                        />
                      ))}
                    </div>
                  )}
                  {!listLoading && !listError && items.length > 0 && hasMore ? (
                    <div className="tc-skill-market__load-more">
                      <button
                        type="button"
                        className="tc-skill-market__btn"
                        disabled={listLoadingMore}
                        onClick={() => { void loadPage(pageNum + 1, true); }}
                      >
                        {listLoadingMore ? $('加载中…') : $('加载更多')}
                      </button>
                    </div>
                  ) : null}
                  {!listLoading && !listError && items.length > 0 ? (
                    <div className="tc-skill-market__list-foot">{listFootText}</div>
                  ) : null}
                </div>
              </div>

              <SkillDetailPanel
                item={detail}
                charge={selectedCharge}
                loading={detailLoading}
                error={detailError}
                onRetry={() => setDetailReloadToken((prev) => prev + 1)}
                onUse={handleUseRequest}
                onEdit={openEditEditor}
                onDelete={handleDeleteRequest}
                onToggleFavorite={(next) => { void handleToggleFavorite(next); }}
                onToggleLike={(next) => { void handleToggleLike(next); }}
                favoritePending={detail ? Boolean(socialPending[socialKeyOf('favorite', detail.id)]) : false}
                likePending={detail ? Boolean(socialPending[socialKeyOf('like', detail.id)]) : false}
                useDisabled={useDisabled}
              />
            </div>
          </div>
        )}

        {incomeOpened ? (
          <SkillIncomePanel onClose={() => setIncomeOpened(false)} />
        ) : null}

        {confirmState ? (
          <div className="tc-skill-market__confirm-layer" role="presentation">
            <div
              className="tc-skill-market__confirm-card"
              role="dialog"
              aria-modal="true"
              aria-labelledby="tc-skill-market-confirm-title"
            >
              <div className={confirmState.kind === 'delete'
                ? 'tc-skill-market__confirm-icon tc-skill-market__confirm-icon--danger'
                : 'tc-skill-market__confirm-icon'}
              >
                {confirmState.kind === 'delete'
                  ? <IconTrash className="tc-skill-market__confirm-icon-svg" size={16} />
                  : <IconWallet className="tc-skill-market__confirm-icon-svg" size={16} />}
              </div>
              <h3 className="tc-skill-market__confirm-title" id="tc-skill-market-confirm-title">
                {confirmState.kind === 'delete' ? $('删除技能') : $('使用付费技能')}
              </h3>
              {confirmState.kind === 'use' ? (
                <p className="tc-skill-market__confirm-desc">
                  {$t('「{{name}}」为付费技能，本次会话首次使用将扣除', { name: confirmState.item.name })}
                  <strong className="tc-skill-market__confirm-strong">
                    {$t('{{credit}} 积分', { credit: confirmState.charge.totalCredit })}
                  </strong>
                  {confirmState.charge.platformFee > 0
                    ? $t('（技能 {{skillPrice}} + 平台使用费 {{platformFee}}）', {
                      skillPrice: confirmState.charge.skillPrice,
                      platformFee: confirmState.charge.platformFee,
                    })
                    : ''}
                  {confirmState.charge.estimated
                    ? $('；平台使用费未由市场接口返回，最终以服务端结算为准')
                    : ''}
                  {$('。本会话内重复使用不再扣费。')}
                </p>
              ) : (
                <p className="tc-skill-market__confirm-desc">
                  {$t('删除后「{{name}}」不再出现在超市，历史对话不受影响。此操作不可撤销。', { name: confirmState.item.name })}
                </p>
              )}
              <div className="tc-skill-market__confirm-actions">
                <button
                  type="button"
                  className="tc-skill-market__btn"
                  onClick={() => setConfirmState(null)}
                  disabled={deleting}
                >
                  {$('取消')}
                </button>
                {confirmState.kind === 'use' ? (
                  <button
                    type="button"
                    className="tc-skill-market__btn tc-skill-market__btn--primary"
                    onClick={() => commitUse(confirmState.item, confirmState.charge)}
                  >
                    {$t('扣 {{credit}} 积分并使用', { credit: confirmState.charge.totalCredit })}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="tc-skill-market__btn tc-skill-market__btn--danger"
                    onClick={() => { void confirmDelete(confirmState.item); }}
                    disabled={deleting}
                  >
                    {deleting ? $('删除中…') : $('确认删除')}
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}