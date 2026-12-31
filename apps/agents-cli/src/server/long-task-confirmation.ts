import type { Json } from './long-task-types.js';

/** 本轮确认集合不合法时使用的稳定原因码。 */
import type { ConfirmationIssue } from './long-task-protocol.js';
export type { ConfirmationIssue } from './long-task-protocol.js';

/** 与运行层最终校验保持一致：缺省按零确认，只能是无重复的本轮事件 ID 子集。 */
export function confirmationIssue(value: unknown, delivered: readonly string[]): ConfirmationIssue | undefined {
  const ids = value ?? [];
  if (!Array.isArray(ids)) return 'NOT_ARRAY';
  if (new Set(ids).size !== ids.length) return 'DUPLICATE';
  if (ids.some(id => typeof id !== 'string' || !delivered.includes(id))) return 'NOT_DELIVERED';
  return undefined;
}

/** 历史决策里的 processedEventIds 只属于上一轮，传给模型前必须移除，避免被误当本轮可回填值。 */
export function withoutPreviousConfirmation(continuation: Json): Json {
  const previous = continuation.output;
  if (previous === null || typeof previous !== 'object' || Array.isArray(previous)) return continuation;
  const output = { ...(previous as Json) };
  delete output.processedEventIds;
  return { ...continuation, output };
}

/** 确认字段的结构性纠错提示；只说明当前允许的 eventId，不回显模型正文。 */
export function confirmationCorrection(delivered: readonly string[], issue: ConfirmationIssue): string {
  return '上一条决策的 processedEventIds 不合法（' + issue + '），已拒绝。' +
    'processedEventIds 必须是本轮 continuation.deliveredEventIds 的无重复子集，只能填其中已处理的字符串；' +
    '本轮 deliveredEventIds=' + JSON.stringify(delivered) + '。' +
    (delivered.length === 0 ? '本轮没有下发事件，processedEventIds 必须是 []。' : '未列出的事件不能填。') +
    '不得沿用上一轮 output 或历史证据里的 processedEventIds。请重写完整合法 JSON，本轮不要调用工具；' +
    'action 仍是 WAIT、FAIL 或 COMPLETE，并保持原决策所需的 wait、reason、evidence 等字段。';
}

/** 只记录协议校验所需的 ID 与截断后的异常类型；非 ID 文本不落日志，防止模型脏输出或敏感正文入日志。 */
export function confirmationLog(runId: string, action: unknown, delivered: readonly string[],
  provided: unknown, issue: ConfirmationIssue): string {
  const shownId = (item: unknown): unknown => {
    if (typeof item !== 'string') return typeof item;
    return item.length <= 128 && /^[A-Za-z0-9_.:-]+$/u.test(item) ? item : { type: 'string', length: item.length };
  };
  const shown = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.slice(0, 32).map(shownId);
    return shownId(value);
  };
  const payload = {
    runId,
    action: typeof action === 'string' ? action.slice(0, 32) : typeof action,
    issue,
    deliveredEventIds: delivered.slice(0, 32).map(id => id.slice(0, 128)),
    processedEventIds: provided === undefined ? 'undefined' : shown(provided),
  };
  return JSON.stringify(payload) ?? '{}';
}