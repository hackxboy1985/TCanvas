/**
 * 失败复核 blocker 的协议值集合，由宿主 catalog.failReviewBlockers 声明。
 * 只做协议值合法性检查；不判断任何业务语义。
 */
export const FAIL_REVIEW_BLOCKERS = ['AUTHORIZATION', 'TASK_FAILED', 'NO_SAFE_ACTION', 'CREDIT_INSUFFICIENT'] as const;

export type FailReviewBlocker = string;

/** 校验宿主声明的 blocker 枚举数组：非空、去重、全为大写下划线协议名。 */
export function validFailReviewBlockers(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 64 && new Set(value).size === value.length
    && value.every(item => typeof item === 'string' && /^[A-Z][A-Z0-9_]{1,95}$/.test(item));
}

/** 仅认宿主声明的协议枚举值；默认值仅供未接 catalog 的单元测试使用。 */
export function isFailReviewBlocker(value: unknown, allowed: readonly string[] = FAIL_REVIEW_BLOCKERS): value is FailReviewBlocker {
  return typeof value === 'string' && allowed.includes(value);
}
