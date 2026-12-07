/**
 * SKILL 超市前端类型、枚举与计费解析。
 *
 * <p>后端契约见 doc/canvas-agent/skill-market-design.md §4/§15：
 * 列表项字段以服务端返回为准，前端不自行推断权限；市场接口暂未返回
 * free/totalCredit/platformFee 时，用能力菜单（/api/canvas/agent/skills）的
 * 计费结果补齐，仍缺失时按 creditPrice 估算并标记 estimated。</p>
 */

/** 超市范围常量：PUBLIC=系统公开+所有用户公开；MINE=仅自己的全部；FAVORITE=我收藏的公开技能 */
export const SKILL_MARKET_SCOPE = {
  /** 公开市场 */
  PUBLIC: 'PUBLIC',
  /** 我的技能 */
  MINE: 'MINE',
  /** 我的收藏 */
  FAVORITE: 'FAVORITE',
} as const;

/** 超市范围列表（Tab 顺序：收藏排在自有之后） */
export const SKILL_MARKET_SCOPES = [
  SKILL_MARKET_SCOPE.PUBLIC,
  SKILL_MARKET_SCOPE.MINE,
  SKILL_MARKET_SCOPE.FAVORITE,
] as const;

/** 超市范围类型 */
export type SkillMarketScope = (typeof SKILL_MARKET_SCOPES)[number];

/** 排序方式常量（与后端 sortBy 参数一致） */
export const SKILL_MARKET_SORT = {
  /** 默认排序（服务端排序：系统技能、权重、更新时间） */
  DEFAULT: 'DEFAULT',
  /** 使用最多 */
  USE: 'USE',
  /** 收藏最多 */
  FAVORITE: 'FAVORITE',
  /** 点赞最多 */
  LIKE: 'LIKE',
} as const;

/** 排序方式类型 */
export type SkillMarketSort = (typeof SKILL_MARKET_SORT)[keyof typeof SKILL_MARKET_SORT];

/** 排序下拉选项（Tab 共用，切换后重新拉第一页） */
export const SKILL_MARKET_SORT_OPTIONS: ReadonlyArray<{ value: SkillMarketSort; label: string }> = [
  { value: SKILL_MARKET_SORT.DEFAULT, label: '默认排序' },
  { value: SKILL_MARKET_SORT.USE, label: '使用最多' },
  { value: SKILL_MARKET_SORT.FAVORITE, label: '收藏最多' },
  { value: SKILL_MARKET_SORT.LIKE, label: '点赞最多' },
];

/** 搜索词最大字符数（后端 trim 后 ≤64） */
export const SKILL_MARKET_KEYWORD_MAX_LENGTH = 64;

/** 技能级别 */
export const SKILL_LEVEL = {
  /** 系统级（官方维护） */
  SYSTEM: 'SYSTEM',
  /** 用户级（社区/自有） */
  USER: 'USER',
} as const;

/** 技能级别类型 */
export type SkillLevel = (typeof SKILL_LEVEL)[keyof typeof SKILL_LEVEL];

/** 可见性：1=公开，0=私有 */
export const SKILL_VISIBILITY = {
  /** 私有：仅自己可见 */
  PRIVATE: 0,
  /** 公开：进入公开市场 */
  PUBLIC: 1,
} as const;

/** 可见性类型 */
export type SkillVisibility = (typeof SKILL_VISIBILITY)[keyof typeof SKILL_VISIBILITY];

/** 列表分页大小（与后端默认一致） */
export const SKILL_MARKET_PAGE_SIZE = 12;

/** 收益明细分页大小 */
export const SKILL_INCOME_PAGE_SIZE = 10;

/** 说明最大字符数 */
export const SKILL_DESCRIPTION_MAX_LENGTH = 500;

/** 正文最大字符数 */
export const SKILL_CONTENT_MAX_LENGTH = 20000;

/** 名称最小/最大字符数 */
export const SKILL_NAME_MIN_LENGTH = 2;
/** 名称最大字符数 */
export const SKILL_NAME_MAX_LENGTH = 64;

/** 标签最大个数 */
export const SKILL_TAG_MAX_COUNT = 5;
/** 单个标签最大字符数 */
export const SKILL_TAG_MAX_LENGTH = 12;
/** 标签总长度上限（后端拼接后长度） */
export const SKILL_TAG_TOTAL_MAX_LENGTH = 255;

/** 价格上限（单技能 0..10 积分） */
export const SKILL_PRICE_MAX = 10;

/** 搜索防抖毫秒数 */
export const SKILL_MARKET_SEARCH_DEBOUNCE_MS = 300;

/** 分类选项：编码必须与后端 LensAgentSkillCategory 一致（当前后端为 TOOL） */
export const SKILL_CATEGORY_OPTIONS = [
  { code: 'STORYBOARD', label: '分镜创作' },
  { code: 'VIDEO', label: '视频生成' },
  { code: 'ASSET', label: '角色场景资产' },
  { code: 'SCRIPT', label: '剧本文案' },
  { code: 'AUDIO', label: '音频字幕' },
  { code: 'TOOL', label: '效率工具' },
  { code: 'OTHER', label: '其他' },
] as const;

/** 分类编码 -> 中文名（含历史/文档里的 EFFICIENCY 兼容映射） */
const SKILL_CATEGORY_LABEL_MAP: Record<string, string> = {
  STORYBOARD: '分镜创作',
  VIDEO: '视频生成',
  ASSET: '角色场景资产',
  SCRIPT: '剧本文案',
  AUDIO: '音频字幕',
  TOOL: '效率工具',
  // 用户需求里写的是 EFFICIENCY，后端枚举当前是 TOOL；仅用于展示兼容
  EFFICIENCY: '效率工具',
  OTHER: '其他',
};

/**
 * 解析分类中文名：优先使用后端 categoryLabel，其次本地映射。
 *
 * @param code 分类编码
 * @param label 后端返回的分类中文名
 * @returns 展示文案（未知编码返回原编码或「其他」）
 */
export function resolveSkillCategoryLabel(code: string, label?: string | null): string {
  const normalizedLabel = String(label || '').trim();
  if (normalizedLabel) return normalizedLabel;
  const normalizedCode = String(code || '').trim();
  if (!normalizedCode) return '其他';
  return SKILL_CATEGORY_LABEL_MAP[normalizedCode] || normalizedCode;
}

/**
 * 标签归一化：后端历史字段是逗号分隔字符串，新契约是数组，两种都兼容。
 *
 * @param value 原始标签值
 * @returns 去空白、去重后的标签数组
 */
export function normalizeSkillTags(value: unknown): string[] {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const result: string[] = [];
  rawList.forEach((raw) => {
    const tag = String(raw == null ? '' : raw).trim();
    if (!tag) return;
    if (result.indexOf(tag) === -1) result.push(tag);
  });
  return result;
}

/** 技能超市列表项（字段与后端 LensAgentSkillMarketItemVo 对齐） */
export type SkillMarketItem = {
  /** 主键 */
  id: number;
  /** 技能标识（聊天请求 skillKey） */
  skillKey: string;
  /** 技能名称 */
  name: string;
  /** 技能说明（原样返回，前端截断） */
  description: string;
  /** 级别 */
  level: SkillLevel;
  /** 可见性 */
  visible: SkillVisibility;
  /** 所属用户 ID，0=系统 */
  ownerUserId: number;
  /** 所属展示名：官方/我/社区用户 */
  ownerName: string;
  /** 是否本人创建 */
  mine: boolean;
  /** 是否可本轮使用 */
  canUse: boolean;
  /** 是否可编辑 */
  canEdit: boolean;
  /** 是否可删除 */
  canDelete: boolean;
  /** 分类编码 */
  categoryCode: string;
  /** 分类中文名 */
  categoryLabel: string;
  /** 标签数组 */
  tags: string[];
  /** 封面图 URL（字段保留，本期不展示） */
  coverUrl: string;
  /** 技能单价（0=免费） */
  creditPrice: number;
  /** 服务端算出的实付积分；null=后端未返回 */
  totalCredit: number | null;
  /** 服务端算出的免否；null=后端未返回 */
  free: boolean | null;
  /** 平台使用费；null=后端未返回 */
  platformFee: number | null;
  /** 累计使用次数 */
  useCount: number;
  /** 累计收藏数 */
  favoriteCount: number;
  /** 累计点赞数 */
  likeCount: number;
  /** 当前用户是否已收藏 */
  favorited: boolean;
  /** 当前用户是否已点赞 */
  liked: boolean;
  /** 更新时间（后端 Date，序列化后为字符串） */
  updateTime: string;
};

/** 技能超市详情（正文按权限返回） */
export type SkillMarketDetail = SkillMarketItem & {
  /** 正文是否可读（本人/管理员） */
  contentReadable: boolean;
  /** 技能正文，仅 contentReadable=true 有值 */
  content: string | null;
  /** 创建时间 */
  createTime: string;
};

/** 分页响应 */
export type SkillMarketPage = {
  /** 总数 */
  total: number;
  /** 当前页 */
  pageNum: number;
  /** 每页条数 */
  pageSize: number;
  /** 列表项 */
  items: SkillMarketItem[];
};

/** 作者收益明细条目（GET /api/canvas/agent/skill-market/income） */
export type SkillIncomeItem = {
  /** 收益记录主键 */
  id: number;
  /** 技能主键 */
  skillId: number;
  /** 技能名称 */
  skillName: string;
  /** 本笔收益积分 */
  amount: number;
  /** 来源用户 ID */
  fromUserId: number;
  /** 来源对话 sessionId（列表内截断展示） */
  sessionId: string;
  /** 来源剧 ID，0=未关联 */
  dramaId: number;
  /** 来源剧集数，0=未关联 */
  episodeNum: number;
  /** 收益时间（后端 Date，序列化后为字符串） */
  createTime: string;
};

/** 作者收益明细分页 */
export type SkillIncomePage = {
  /** 总条数 */
  total: number;
  /** 合计积分 */
  totalAmount: number;
  /** 当前页 */
  pageNum: number;
  /** 每页条数 */
  pageSize: number;
  /** 明细列表 */
  items: SkillIncomeItem[];
};

/** 能力菜单返回的计费提示（/api/canvas/agent/skills） */
export type SkillMarketBillingHint = {
  /** 单次实付积分 */
  totalCredit: number;
  /** 是否免费 */
  free: boolean;
  /** 平台使用费 */
  platformFee: number;
  /** 技能单价 */
  creditPrice: number;
};

/** skillKey -> 计费提示 */
export type SkillMarketBillingHintMap = Record<string, SkillMarketBillingHint>;

/** 前端解析出的计费信息 */
export type SkillMarketCharge = {
  /** 本次使用实付积分 */
  totalCredit: number;
  /** 是否免费 */
  free: boolean;
  /** 平台使用费 */
  platformFee: number;
  /** 技能单价 */
  skillPrice: number;
  /** true=缺少服务端计费字段，前端按单价估算 */
  estimated: boolean;
};

/**
 * 解析某技能对当前用户的计费信息。
 *
 * <p>优先级：市场接口显式字段 > 能力菜单计费结果 > 本地估算。
 * 自己的技能恒为免费；未知平台费时标记 estimated，提示以服务端结算为准。</p>
 *
 * @param item 市场列表项/详情
 * @param hints 能力菜单计费提示
 * @returns 计费信息
 */
export function resolveSkillCharge(
  item: SkillMarketItem,
  hints: SkillMarketBillingHintMap,
): SkillMarketCharge {
  const hint = hints[item.skillKey];
  const skillPrice = Math.max(0, Number(item.creditPrice) || 0);
  // 自己的技能由服务端按 0 结算，前端直接展示免费
  if (item.mine) {
    return { totalCredit: 0, free: true, platformFee: 0, skillPrice, estimated: false };
  }
  if (typeof item.totalCredit === 'number') {
    const totalCredit = Math.max(0, item.totalCredit);
    const platformFee = typeof item.platformFee === 'number' ? Math.max(0, item.platformFee) : 0;
    return {
      totalCredit,
      free: item.free === null ? totalCredit <= 0 : item.free,
      platformFee,
      skillPrice,
      estimated: false,
    };
  }
  if (hint) {
    return {
      totalCredit: Math.max(0, hint.totalCredit),
      free: hint.free,
      platformFee: Math.max(0, hint.platformFee),
      skillPrice,
      estimated: false,
    };
  }
  // 系统技能不叠加平台使用费；社区技能的平台费无法从市场接口得知，按单价展示并标记估算
  const estimated = item.level === SKILL_LEVEL.USER && skillPrice > 0;
  return {
    totalCredit: skillPrice,
    free: skillPrice <= 0,
    platformFee: 0,
    skillPrice,
    estimated,
  };
}

/** 新建/编辑保存入参（tags 按后端契约用逗号分隔字符串） */
export type SkillMarketSavePayload = {
  /** 名称 */
  name: string;
  /** 说明 */
  description: string;
  /** 正文 */
  content: string;
  /** 可见性 */
  visible: SkillVisibility;
  /** 价格 0..10 */
  creditPrice: number;
  /** 分类编码 */
  categoryCode: string;
  /** 标签（逗号分隔） */
  tags: string;
  /** 封面 URL（字段保留） */
  coverUrl: string;
};

/** 编辑表单值（标签用数组，提交时再拼字符串） */
export type SkillEditorValues = {
  /** 名称 */
  name: string;
  /** 说明 */
  description: string;
  /** 正文 */
  content: string;
  /** 可见性 */
  visible: SkillVisibility;
  /** 价格 */
  creditPrice: number;
  /** 分类编码 */
  categoryCode: string;
  /** 标签数组 */
  tags: string[];
  /** 封面 URL */
  coverUrl: string;
};
