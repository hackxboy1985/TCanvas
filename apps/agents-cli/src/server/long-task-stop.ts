import { createHash } from 'node:crypto';
import type { Row, Scope } from './long-task-types.js';
import type { Trace } from './long-task-operations.js';
import { safeContext, failureContext } from './long-task-review-context.js';
import { matchesReviewDetail, validIssue, validReviewFormat } from './long-task-failure-review.js';

/** 复核纠偏额度耗尽时的统一停止码。 */
export const failReviewInvalid = 'FAIL_REVIEW_INVALID';

/** 封权回包已明确交付；只允许据同号、已验收的真实结果恢复成功。 */
export class CommittedDelivery extends Error {
  constructor(readonly deliveryId: unknown, readonly receipt: unknown) {
    super('ALREADY_COMMITTED');
  }
}

/** 只允许无未决业务派发的确定错误进入封权；禁止把网络异常或回执未知视为业务失败。 */
const deterministic = new Set([
  'STEP_LIMIT', 'TURN_LIMIT', 'DEADLINE', 'MODEL_INPUT_LIMIT',
  'INVALID_MODEL_BUDGET', 'INVALID_LIMITS', 'TOOL_LIMIT', 'TOOL_DENIED',
  'INVALID_TOOL_ARGS', 'INVALID_TOOL_CALL', 'INVALID_TURN', 'INVALID_GRANT',
  'INVALID_CATALOG', 'INVALID_TOOL', 'INVALID_DECISION', 'INVALID_CONFIRMATION', failReviewInvalid,
  'INVALID_WAIT', 'INVALID_TIMER', 'INVALID_ENVELOPE', 'INVALID_COMPLETION', 'CREDIT_INSUFFICIENT',
  'RESPONSE_LIMIT', 'TRUNCATED', 'CONTENT_FILTER', 'MODEL_UNAVAILABLE',
  'CATALOG_UNAVAILABLE',
  'OPERATION_UNCONFIRMED', 'TASK_NOT_FOUND', 'TASK_LOOKUP_FAILED', 'TASK_WAIT_TIMEOUT', 'SESSION_EVENT_FAILED',
  'TURN_CLOSE_UNCONFIRMED', 'LEASE_EXPIRED', 'TURN_FAILED', 'DELIVERY_UNCONFIRMED',
]);

/** 执行器与运行时共用同一判定，原始异常正文不出站。 */
export function failureCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.message === 'INVALID_DEADLINE') return 'DEADLINE';
  return deterministic.has(error.message) ? error.message : undefined;
}

export type Outcome = { sessionId: string; attemptId: string | null; claimVersion: number; at: number;
  runId: string; status: 'FAILED' | 'CANCELLED'; errorCode: string | null; errMsg?: string; eventId: string; trace?: Trace;
  sealPending?: boolean; verifySealFirst?: boolean; waitId?: string; receiptChecks?: number };
export type PendingOutcome = { scope: Scope; event: Outcome; key: string };

/** 日志与封权共享稳定操作号，日志写入只走会话事件接口。 */
export function stopId(scope: Scope, reason: string) {
  const parts = [scope.providerId, scope.tenantId, scope.runId, reason];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** 对状态查询和停止回调按最终原因做相同投影，不修改原始追踪或待核对记录。 */
export function stopTrace(trace: Trace | undefined, reason: unknown): Trace | undefined {
  if (!trace) return;
  const visible = { ...trace };
  if (reason !== failReviewInvalid || !validIssue(visible.reviewIssue)) delete visible.reviewIssue;
  const context = visible.reviewIssue && safeContext(visible.reviewContext);
  if (!context || !(visible.reviewContextSource === 'LAST_RECEIPT' ||
      (visible.reviewContextSource === 'MATCHED' && failureContext(context)))) {
    delete visible.reviewContext;
    delete visible.reviewContextSource;
  } else visible.reviewContext = context;
  if (!matchesReviewDetail(visible.reviewIssue, visible.reviewDetail)) delete visible.reviewDetail;
  if (!validReviewFormat(visible.reviewDetail, visible.reviewField, visible.reviewRule)) {
    delete visible.reviewField;
    delete visible.reviewRule;
  }
  return visible;
}

/** 仅投影安全的运行身份和枚举码；取消不是错误，未决操作须保留真实尝试身份。 */
export function outcome(scope: Scope, row: Row, reason: string, at: number): Outcome {
  const { sessionId } = row.data;
  if (typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(at)) throw new Error('INVALID_STOP');
  const cancelled = reason === 'CANCELLED';
  if (!cancelled && reason !== 'AGENT_FAILED' && !deterministic.has(reason)) throw new Error('INVALID_STOP');
  const trace = stopTrace(row.data.trace as Trace | undefined, reason);
  // Agent 返回的 errMsg 原样随停止结果提交；不限制只在 FAIL_REVIEW_INVALID 出现。
  const errMsg = typeof row.data.errMsg === 'string' ? row.data.errMsg : undefined;
  return { sessionId, attemptId: row.attemptId || null, claimVersion: row.claim, at, runId: scope.runId,
    status: cancelled ? 'CANCELLED' : 'FAILED', errorCode: cancelled ? null : reason,
    ...(errMsg !== undefined ? { errMsg } : {}), eventId: stopId(scope, reason), trace };
}
