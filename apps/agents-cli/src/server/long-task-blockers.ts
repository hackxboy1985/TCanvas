/**
 * 失败复核 blocker 的协议声明，由宿主 catalog.failReviewBlockers 下发。
 * 每个 blocker 带 retryable：true 时首次 FAIL 仍被打回复审，false 的确定性阻断可直接采纳。
 */
export const FAIL_REVIEW_BLOCKERS = ['AUTHORIZATION', 'TASK_FAILED', 'NO_SAFE_ACTION', 'CREDIT_INSUFFICIENT'] as const;

export type FailReviewBlocker = string;
export type FailReviewBlockerDeclaration = { blocker: FailReviewBlocker; retryable: boolean };

/** 单测默认声明：与 Java Blocker 当前约定一致，仅用于未接 catalog 的单元测试。 */
export const FAIL_REVIEW_BLOCKER_DECLARATIONS: readonly FailReviewBlockerDeclaration[] = FAIL_REVIEW_BLOCKERS.map(blocker =>
  ({ blocker, retryable: blocker === 'TASK_FAILED' }));

/** 校验宿主声明的 blocker 数组：非空、去重、每项只有 blocker 与 retryable 两个字段。 */
export function validFailReviewBlockers(value: unknown): value is readonly FailReviewBlockerDeclaration[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const { blocker, retryable } = item as Record<string, unknown>;
    if (Object.keys(item).length !== 2 || typeof blocker !== 'string' ||
        !/^[A-Z][A-Z0-9_]{1,95}$/.test(blocker) || typeof retryable !== 'boolean' || seen.has(blocker)) return false;
    seen.add(blocker);
  }
  return true;
}

export function blockerNames(declarations: readonly FailReviewBlockerDeclaration[]): string[] {
  return declarations.map(item => item.blocker);
}

export function retryableBlockers(declarations: readonly FailReviewBlockerDeclaration[]): ReadonlySet<string> {
  return new Set(declarations.filter(item => item.retryable).map(item => item.blocker));
}

/** 仅认宿主声明的协议枚举值；默认值仅供未接 catalog 的单元测试使用。 */
export function isFailReviewBlocker(value: unknown, allowed: readonly string[] = FAIL_REVIEW_BLOCKERS): value is FailReviewBlocker {
  return typeof value === 'string' && allowed.includes(value);
}
