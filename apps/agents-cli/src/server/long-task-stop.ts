import { createHash } from 'node:crypto';
import { DETERMINISTIC_STOP_CODES } from './long-task-protocol.js';
import type { Json, Row, Scope } from './long-task-types.js';
import type { Trace } from './long-task-operations.js';
import { cliMessage, frameworkDiagnostic } from './long-task-diagnostic.js';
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
const deterministic = new Set<string>(DETERMINISTIC_STOP_CODES);

/** 执行器与运行时共用同一判定，原始异常正文不出站。 */
export function failureCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.message === 'INVALID_DEADLINE') return 'DEADLINE';
  return deterministic.has(error.message) ? error.message : undefined;
}

export type Outcome = { sessionId: string; attemptId: string | null; claimVersion: number; at: number;
  runId: string; status: 'FAILED' | 'CANCELLED'; errorCode: string | null; errMsg?: string; eventId: string; trace?: Trace;
  cancelReason?: typeof USER_CANCEL; sealPending?: boolean; verifySealFirst?: boolean; waitId?: string; receiptChecks?: number };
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

/** 仅宿主明确的用户取消命令可归因于用户，不能采用旧轮次说明或外部正文。 */
export const USER_CANCEL = 'USER_CANCEL';
export function cancelMessage(cancelReason: unknown): string {
  if (cancelReason !== USER_CANCEL) throw new Error('INVALID_CANCEL');
  return cliMessage('用户取消');
}

/** 待发事件只能沿用已确认的来源，不从空错误码推断取消。 */
export function outcomeReason(event: Outcome): string {
  if (event.status === 'CANCELLED') {
    if (event.cancelReason !== USER_CANCEL || event.errorCode !== null) throw new Error('INVALID_CANCEL');
    return event.status;
  }
  if (!event.errorCode || event.errorCode === 'CANCELLED' || event.cancelReason !== undefined) throw new Error('INVALID_STOP');
  return event.errorCode;
}

/** 仅采纳当前失败决策或复核耗尽的专属说明；历史等待和纠偏过程中的文字都不能解释框架异常。 */
export function stopMessage(row: Row, reason: string, trace: Trace, changes: Json, at: number): string {
  if (reason === 'CANCELLED') return cancelMessage(changes.cancelReason);
  const current = reason === failReviewInvalid
    ? (row.status === 'CHECKING' ? (row.data.checking as Json | undefined)?.errMsg : row.tracking?.errMsg)
    : reason === 'AGENT_FAILED' || reason === 'CREDIT_INSUFFICIENT' ? changes.errMsg : undefined;
  if (typeof current === 'string' && current.trim()) return current;
  const progress = (changes.safeProgress ?? row.tracking?.safeProgress ?? row.data.safeProgress) as Json | undefined;
  // 核账截止仍保留专项错误码；普通查账失败不能误报整单到期。
  const checkExpired = row.status === 'CHECKING' && at >= row.deadline &&
    (reason === 'TASK_LOOKUP_FAILED' || reason === 'TASK_WAIT_TIMEOUT');
  return frameworkDiagnostic(reason, row, trace, changes.tasks ?? row.data.tasks, progress, checkExpired);
}

/** 仅投影安全的运行身份和枚举码；取消不是错误，未决操作须保留真实尝试身份。 */
export function outcome(scope: Scope, row: Row, reason: string, at: number): Outcome {
  const { sessionId } = row.data;
  if (typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(at)) throw new Error('INVALID_STOP');
  const cancelled = reason === 'CANCELLED';
  if (!cancelled && reason !== 'AGENT_FAILED' && !deterministic.has(reason)) throw new Error('INVALID_STOP');
  const trace = stopTrace(row.data.trace as Trace | undefined, reason);
  // 交付回读可能改变终止原因，不能把上一次封权原因当成交付未确认的说明。
  const errMsg = reason === 'DELIVERY_UNCONFIRMED' && row.data.stopReason !== reason
    ? frameworkDiagnostic(reason, row, { phase: 'DELIVERY', taskIds: [] }, row.data.tasks)
    : typeof row.data.errMsg === 'string' ? row.data.errMsg : undefined;
  return { sessionId, attemptId: row.attemptId || null, claimVersion: row.claim, at, runId: scope.runId,
    status: cancelled ? 'CANCELLED' : 'FAILED', errorCode: cancelled ? null : reason,
    ...(cancelled && row.data.cancelReason === USER_CANCEL ? { cancelReason: USER_CANCEL } : {}),
    ...(errMsg !== undefined ? { errMsg } : {}), eventId: stopId(scope, reason), trace };
}
