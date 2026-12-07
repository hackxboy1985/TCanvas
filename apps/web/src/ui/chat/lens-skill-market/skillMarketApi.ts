/**
 * SKILL 超市接口封装。
 *
 * <p>接口契约：
 * <ul>
 *   <li>GET  /api/canvas/agent/skill-market?scope=PUBLIC|MINE|FAVORITE&sortBy=DEFAULT|USE|FAVORITE|LIKE&categoryCode=&tag=&keyword=&pageNum=&pageSize=</li>
 *   <li>GET  /api/canvas/agent/skill-market/{id}</li>
 *   <li>POST /api/canvas/agent/skill-market/{id}/favorite  body {active} -> {favorited,favoriteCount}</li>
 *   <li>POST /api/canvas/agent/skill-market/{id}/like      body {active} -> {liked,likeCount}</li>
 *   <li>GET  /api/canvas/agent/skill-market/income?pageNum=&pageSize= -> {total,totalAmount,items}</li>
 *   <li>POST /api/canvas/agent/skill-market</li>
 *   <li>PUT  /api/canvas/agent/skill-market/{id}</li>
 *   <li>DELETE /api/canvas/agent/skill-market/{id}</li>
 *   <li>GET  /api/canvas/agent/skills（能力菜单，用于补齐计费展示）</li>
 * </ul>
 * 所有接口都带 lens 的 Admin-Token（cookie）并以 Bearer 头发送。</p>
 */
import { $, $t } from '../../../canvas/i18n';
import {
  SKILL_INCOME_PAGE_SIZE,
  SKILL_LEVEL,
  SKILL_MARKET_PAGE_SIZE,
  SKILL_VISIBILITY,
  normalizeSkillTags,
  resolveSkillCategoryLabel,
  type SkillIncomeItem,
  type SkillIncomePage,
  type SkillMarketBillingHintMap,
  type SkillMarketDetail,
  type SkillMarketItem,
  type SkillMarketPage,
  type SkillMarketSavePayload,
  type SkillMarketScope,
  type SkillMarketSort,
  type SkillLevel,
  type SkillVisibility,
} from './skillMarketTypes';

/** 技能超市接口前缀 */
const SKILL_MARKET_ENDPOINT = '/api/canvas/agent/skill-market';

/** 能力菜单接口（计费补齐） */
const SKILL_MENU_ENDPOINT = '/api/canvas/agent/skills';

/** 接口错误：保留后端业务码与 msg，供表单/列表展示中文原因 */
export class SkillMarketApiError extends Error {
  /** HTTP 状态码 */
  readonly httpStatus: number;

  /** 后端业务码（可能等于 HTTP 状态码） */
  readonly code: number;

  /**
   * 构造接口错误。
   *
   * @param message  面向用户的错误原因（优先后端 msg）
   * @param httpStatus HTTP 状态码
   * @param code     后端业务码
   */
  constructor(message: string, httpStatus = 0, code = 0) {
    super(message);
    this.name = 'SkillMarketApiError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

/** 读取 cookie（lens 的 Admin-Token 存在 cookie，画布与 lens 后端同 host 共享） */
function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return match ? decodeURIComponent(match[1]) : null;
}

/** 把未知值收窄为对象（排除数组/null） */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** 转数字；非法时用 fallback */
function toNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 转可空数字；缺失/非法返回 null */
function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 转可空布尔；兼容 1/0 与字符串 */
function toNullableBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return null;
}

/** 转字符串（null/undefined -> ''） */
function toStringValue(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

/** 统一请求入口：发送请求、解析 RuoYi 包装、抛中文错误 */
async function requestSkillMarket(
  url: string,
  options?: RequestInit,
): Promise<Record<string, unknown>> {
  const token = readCookie('Admin-Token');
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
  };
  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      headers,
      credentials: 'include',
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SkillMarketApiError($t('请求技能超市失败：{{reason}}', { reason }));
  }
  const rawText = await response.text().catch(() => '');
  let parsed: unknown = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new SkillMarketApiError(
      $t('技能超市接口返回非 JSON（HTTP {{status}}），请确认后端已启动并已登录', { status: response.status }),
      response.status,
    );
  }
  const body = asRecord(parsed);
  if (!body) {
    throw new SkillMarketApiError(
      $t('技能超市接口返回格式异常（HTTP {{status}}）', { status: response.status }),
      response.status,
    );
  }
  const code = toNumber(body.code, response.ok ? 200 : response.status);
  if (!response.ok || code !== 200) {
    const msg = toStringValue(body.msg).trim() || toStringValue(body.message).trim();
    throw new SkillMarketApiError(
      msg || $t('技能超市接口失败（HTTP {{status}}）', { status: response.status }),
      response.status,
      code,
    );
  }
  return body;
}

/**
 * 归一化列表项。
 *
 * <p>兼容 tags 的数组/逗号字符串两种返回；计费字段缺失时置 null，
 * 由 resolveSkillCharge 决定是否用能力菜单补齐或估算。</p>
 *
 * @param raw 后端返回的原始列表项
 * @returns 前端列表项
 */
export function normalizeSkillMarketItem(raw: unknown): SkillMarketItem {
  const record = asRecord(raw);
  if (!record) {
    throw new SkillMarketApiError($('技能数据格式不正确'));
  }
  const id = toNumber(record.id, 0);
  const skillKey = toStringValue(record.skillKey).trim();
  const name = toStringValue(record.name).trim();
  if (id <= 0 || !skillKey || !name) {
    throw new SkillMarketApiError($('技能数据缺少 id/skillKey/name，无法展示'));
  }
  const level: SkillLevel = toStringValue(record.level) === SKILL_LEVEL.SYSTEM
    ? SKILL_LEVEL.SYSTEM
    : SKILL_LEVEL.USER;
  const visible: SkillVisibility = toNumber(record.visible, SKILL_VISIBILITY.PRIVATE) === SKILL_VISIBILITY.PUBLIC
    ? SKILL_VISIBILITY.PUBLIC
    : SKILL_VISIBILITY.PRIVATE;
  const mine = toNullableBoolean(record.mine) === true;
  const categoryCode = toStringValue(record.categoryCode).trim();
  const free = toNullableBoolean(record.free);
  return {
    id,
    skillKey,
    name,
    description: toStringValue(record.description),
    level,
    visible,
    ownerUserId: toNumber(record.ownerUserId, 0),
    ownerName: toStringValue(record.ownerName).trim()
      || (level === SKILL_LEVEL.SYSTEM ? '官方' : mine ? '我' : '社区用户'),
    mine,
    canUse: toNullableBoolean(record.canUse) !== false,
    canEdit: toNullableBoolean(record.canEdit) ?? mine,
    canDelete: toNullableBoolean(record.canDelete) ?? mine,
    categoryCode,
    categoryLabel: resolveSkillCategoryLabel(categoryCode, toStringValue(record.categoryLabel)),
    tags: normalizeSkillTags(record.tags),
    coverUrl: toStringValue(record.coverUrl),
    creditPrice: Math.max(0, toNumber(record.creditPrice, 0)),
    totalCredit: toNullableNumber(record.totalCredit),
    free,
    platformFee: toNullableNumber(record.platformFee),
    useCount: Math.max(0, toNumber(record.useCount, 0)),
    favoriteCount: Math.max(0, toNumber(record.favoriteCount, 0)),
    likeCount: Math.max(0, toNumber(record.likeCount, 0)),
    favorited: toNullableBoolean(record.favorited) === true,
    liked: toNullableBoolean(record.liked) === true,
    updateTime: toStringValue(record.updateTime),
  };
}

/**
 * 归一化详情。
 *
 * @param raw 后端返回的原始详情
 * @returns 前端详情
 */
export function normalizeSkillMarketDetail(raw: unknown): SkillMarketDetail {
  const item = normalizeSkillMarketItem(raw);
  const record = asRecord(raw);
  const content = record ? record.content : null;
  return {
    ...item,
    contentReadable: record ? toNullableBoolean(record.contentReadable) === true : false,
    content: typeof content === 'string' ? content : null,
    createTime: record ? toStringValue(record.createTime) : '',
  };
}

/** 列表查询参数 */
export type SkillMarketQuery = {
  /** PUBLIC/MINE/FAVORITE */
  scope: SkillMarketScope;
  /** 排序方式：默认/使用最多/收藏最多/点赞最多 */
  sortBy?: SkillMarketSort;
  /** 关键词 */
  keyword?: string;
  /** 分类编码 */
  categoryCode?: string;
  /** 标签 */
  tag?: string;
  /** 页码 */
  pageNum?: number;
  /** 每页条数 */
  pageSize?: number;
};

/**
 * 查询技能超市分页。
 *
 * @param query 查询参数
 * @returns 分页结果
 */
export async function fetchSkillMarketPage(query: SkillMarketQuery): Promise<SkillMarketPage> {
  const params = new URLSearchParams();
  params.set('scope', query.scope);
  if (query.sortBy) params.set('sortBy', query.sortBy);
  const keyword = String(query.keyword || '').trim();
  if (keyword) params.set('keyword', keyword);
  const categoryCode = String(query.categoryCode || '').trim();
  if (categoryCode) params.set('categoryCode', categoryCode);
  const tag = String(query.tag || '').trim();
  if (tag) params.set('tag', tag);
  params.set('pageNum', String(query.pageNum || 1));
  params.set('pageSize', String(query.pageSize || SKILL_MARKET_PAGE_SIZE));
  const body = await requestSkillMarket(SKILL_MARKET_ENDPOINT + '?' + params.toString());
  const data = body.data;
  if (data === null || data === undefined) {
    throw new SkillMarketApiError($('技能超市返回数据为空'));
  }
  const dataRecord = asRecord(data);
  const itemsSource = dataRecord
    ? (dataRecord.items ?? dataRecord.rows ?? dataRecord.list)
    : data;
  if (!Array.isArray(itemsSource)) {
    throw new SkillMarketApiError($('技能超市返回的列表格式不正确'));
  }
  const items = itemsSource.map((item) => normalizeSkillMarketItem(item));
  return {
    total: Math.max(items.length, toNumber(dataRecord?.total, items.length)),
    pageNum: Math.max(1, toNumber(dataRecord?.pageNum, query.pageNum || 1)),
    pageSize: Math.max(1, toNumber(dataRecord?.pageSize, query.pageSize || SKILL_MARKET_PAGE_SIZE)),
    items,
  };
}

/**
 * 查询技能详情。
 *
 * @param id 技能主键
 * @returns 详情（正文按服务端权限返回）
 */
export async function fetchSkillMarketDetail(id: number): Promise<SkillMarketDetail> {
  const body = await requestSkillMarket(SKILL_MARKET_ENDPOINT + '/' + id);
  if (body.data === null || body.data === undefined) {
    throw new SkillMarketApiError($('技能详情返回数据为空'));
  }
  return normalizeSkillMarketDetail(body.data);
}

/** 收藏/点赞切换结果 */
export type SkillMarketSocialResult = {
  /** 切换后的服务端状态 */
  active: boolean;
  /** 服务端返回的最新计数；null=未返回，保留前端乐观值 */
  count: number | null;
};

/**
 * 收藏 / 取消收藏。
 *
 * @param id     技能主键
 * @param active true=收藏，false=取消收藏
 * @returns 服务端确认后的状态与最新收藏数
 */
export async function toggleSkillMarketFavorite(
  id: number,
  active: boolean,
): Promise<SkillMarketSocialResult> {
  const body = await requestSkillMarket(SKILL_MARKET_ENDPOINT + '/' + id + '/favorite', {
    method: 'POST',
    body: JSON.stringify({ active }),
  });
  const data = asRecord(body.data);
  const favorited = data ? toNullableBoolean(data.favorited) : null;
  return {
    active: favorited === null ? active : favorited,
    count: data ? toNullableNumber(data.favoriteCount) : null,
  };
}

/**
 * 点赞 / 取消点赞。
 *
 * @param id     技能主键
 * @param active true=点赞，false=取消点赞
 * @returns 服务端确认后的状态与最新点赞数
 */
export async function toggleSkillMarketLike(
  id: number,
  active: boolean,
): Promise<SkillMarketSocialResult> {
  const body = await requestSkillMarket(SKILL_MARKET_ENDPOINT + '/' + id + '/like', {
    method: 'POST',
    body: JSON.stringify({ active }),
  });
  const data = asRecord(body.data);
  const liked = data ? toNullableBoolean(data.liked) : null;
  return {
    active: liked === null ? active : liked,
    count: data ? toNullableNumber(data.likeCount) : null,
  };
}

/**
 * 归一化单条收益明细。
 *
 * @param raw 后端返回的原始明细
 * @returns 前端收益明细
 */
function normalizeSkillIncomeItem(raw: unknown): SkillIncomeItem {
  const record = asRecord(raw);
  if (!record) {
    throw new SkillMarketApiError($('收益数据格式不正确'));
  }
  const id = toNumber(record.id, 0);
  if (id <= 0) {
    throw new SkillMarketApiError($('收益数据缺少 id，无法展示'));
  }
  return {
    id,
    skillId: toNumber(record.skillId, 0),
    skillName: toStringValue(record.skillName).trim(),
    amount: toNumber(record.amount, 0),
    fromUserId: toNumber(record.fromUserId, 0),
    sessionId: toStringValue(record.sessionId),
    dramaId: toNumber(record.dramaId, 0),
    episodeNum: toNumber(record.episodeNum, 0),
    createTime: toStringValue(record.createTime),
  };
}

/**
 * 查询作者收益明细分页（仅当前用户自己的 SKILL_INCOME）。
 *
 * @param query 分页参数
 * @returns 收益明细分页
 */
export async function fetchSkillMarketIncome(query: {
  pageNum?: number;
  pageSize?: number;
}): Promise<SkillIncomePage> {
  const pageNum = Math.max(1, query.pageNum || 1);
  const pageSize = Math.max(1, query.pageSize || SKILL_INCOME_PAGE_SIZE);
  const params = new URLSearchParams();
  params.set('pageNum', String(pageNum));
  params.set('pageSize', String(pageSize));
  const body = await requestSkillMarket(SKILL_MARKET_ENDPOINT + '/income?' + params.toString());
  const data = asRecord(body.data);
  if (!data) {
    throw new SkillMarketApiError($('收益明细返回数据为空'));
  }
  // 兼容后端沿用 RuoYi 分页字段 rows 的写法，正式契约为 items
  const itemsSource = Array.isArray(data.items)
    ? data.items
    : Array.isArray(data.rows)
      ? data.rows
      : null;
  if (!itemsSource) {
    throw new SkillMarketApiError($('收益明细返回的列表格式不正确'));
  }
  const items = itemsSource.map((item) => normalizeSkillIncomeItem(item));
  return {
    total: Math.max(0, toNumber(data.total, items.length)),
    totalAmount: toNumber(data.totalAmount, 0),
    pageNum: Math.max(1, toNumber(data.pageNum, pageNum)),
    pageSize: Math.max(1, toNumber(data.pageSize, pageSize)),
    items,
  };
}

/**
 * 创建自己的技能。
 *
 * @param payload 保存入参
 * @returns 后端提示文案 + 详情（详情可能为空，调用方需刷新列表确认）
 */
export async function createSkillMarketSkill(
  payload: SkillMarketSavePayload,
): Promise<{ message: string; item: SkillMarketDetail | null }> {
  const body = await requestSkillMarket(SKILL_MARKET_ENDPOINT, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return {
    message: toStringValue(body.msg).trim(),
    item: body.data === null || body.data === undefined ? null : normalizeSkillMarketDetail(body.data),
  };
}

/**
 * 编辑自己的技能。
 *
 * @param id      技能主键
 * @param payload 保存入参
 * @returns 后端提示文案 + 详情（详情可能为空，调用方需刷新列表确认）
 */
export async function updateSkillMarketSkill(
  id: number,
  payload: SkillMarketSavePayload,
): Promise<{ message: string; item: SkillMarketDetail | null }> {
  const body = await requestSkillMarket(SKILL_MARKET_ENDPOINT + '/' + id, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return {
    message: toStringValue(body.msg).trim(),
    item: body.data === null || body.data === undefined ? null : normalizeSkillMarketDetail(body.data),
  };
}

/**
 * 删除自己的技能（软删）。
 *
 * @param id 技能主键
 * @returns 后端提示文案
 */
export async function deleteSkillMarketSkill(id: number): Promise<string> {
  const body = await requestSkillMarket(SKILL_MARKET_ENDPOINT + '/' + id, { method: 'DELETE' });
  return toStringValue(body.msg).trim();
}

/**
 * 读取能力菜单的计费信息，用于市场卡片/详情补齐 free/totalCredit。
 *
 * <p>市场列表接口当前只返回 creditPrice（后端 VO 未含 totalCredit/free），
 * 这里用同一份用户可用技能清单补齐；拉取失败不阻断超市浏览，但会在控制台告警，
 * 前端计费展示会退化为「按单价估算」并明确提示以服务端结算为准。</p>
 *
 * @returns skillKey -> 计费信息
 */
export async function fetchSkillMarketBillingHints(): Promise<SkillMarketBillingHintMap> {
  try {
    const body = await requestSkillMarket(SKILL_MENU_ENDPOINT);
    const data = body.data;
    const record = asRecord(data);
    const rawItems = Array.isArray(data)
      ? data
      : record && Array.isArray(record.skills)
        ? record.skills
        : [];
    const hints: SkillMarketBillingHintMap = {};
    rawItems.forEach((raw) => {
      const item = asRecord(raw);
      if (!item) return;
      const key = toStringValue(item.key || item.skillKey).trim();
      if (!key) return;
      const creditPrice = Math.max(0, toNumber(item.creditPrice, 0));
      const totalCredit = Math.max(0, toNumber(item.totalCredit, creditPrice));
      hints[key] = {
        creditPrice,
        totalCredit,
        free: toNullableBoolean(item.free) ?? totalCredit <= 0,
        platformFee: Math.max(0, toNumber(item.platformFee, 0)),
      };
    });
    return hints;
  } catch (error) {
    console.warn('[skillMarket] 读取能力菜单计费信息失败，计费展示将按单价估算', error);
    return {};
  }
}

/**
 * 把接口异常转成面向用户的中文原因。
 *
 * @param error 捕获到的异常
 * @returns 中文原因
 */
export function resolveSkillMarketError(error: unknown): string {
  if (error instanceof SkillMarketApiError) return error.message;
  if (error instanceof Error && error.message.trim()) return error.message;
  return $('未知错误，请稍后重试');
}
