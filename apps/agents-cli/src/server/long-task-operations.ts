import type { Json } from './long-task-types.js';
import type { ReviewContext, ContextSource } from './long-task-review-context.js';
import type { ReviewField, ReviewRule } from './long-task-events.js';
import type { ReviewDetail } from './long-task-failure-review.js';

export type { Phase, ReviewIssue, TaskState } from './long-task-protocol.js';
import { TASK_STATES, type Phase, type ReviewIssue, type TaskState } from './long-task-protocol.js';
export type Trace = { phase: Phase; reviewIssue?: ReviewIssue; reviewDetail?: ReviewDetail;
  reviewField?: ReviewField; reviewRule?: ReviewRule;
  reviewContext?: ReviewContext; reviewContextSource?: ContextSource; deliveryId?: string; module?: 'executor' | 'runtime' | 'events' | 'service'; method?: string; providerKind?: 'remote'; tool?: string; operationId?: string; callId?: string; taskIds: string[]; userTaskId?: string };
export type Operation = { tool: string; operationId: string; callId: string; taskIds: string[]; userTaskId?: string };
/** 仅供框架诊断：toolNumber 统计实际派发步数，不是事件序号或成功次数。 */
export type Tracking = { trace: Trace; operations: Operation[]; errMsg?: string;
  modelRequestFailure?: 'TIMEOUT' | 'DISCONNECTED' | 'NO_RESPONSE';
  /** 本轮额外模型通信请求，不含签发事实纠偏或拒答。 */
  modelTransportRetries?: number; modelBodyFailure?: boolean;
  modelNumber?: number; toolNumber?: number; modelHttpStatus?: number };
type Confirmation = { operationId: string; status: 'CONFIRMED'; tasks: { taskId: string; status: TaskState }[];
  userTaskId?: string; userTaskStatus?: TaskState; userTaskQueueId?: string };
type Missing = { error: 'TASK_NOT_FOUND' | 'OPERATION_UNCONFIRMED'; operation: Operation };
const record = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const valid = (value: unknown): value is string => typeof value === 'string' && /^[!-~]{1,256}$/u.test(value);
const status = (value: unknown): value is TaskState => typeof value === 'string' && (TASK_STATES as readonly string[]).includes(value);

/** 仅记录工具关联号和受信的结构化编号，不读取模型生成的文案，不保存工具实参。 */
export function trackOperation(tracking: Tracking, operation: Operation, pending: boolean): Tracking {
  const operations = tracking.operations.filter(item => item.operationId !== operation.operationId);
  if (pending || operation.taskIds.length || operation.userTaskId) operations.push(operation);
  return { ...tracking, operations, trace: { ...operation, providerKind: 'remote', phase: pending ? 'TOOL_DISPATCH' : 'TOOL_RECEIPT' } };
}

/** 原操作号一一匹配，已知编号不得被调换；拒绝未知状态、重复条目和多余任务。 */
export function inspectOperations(request: Operation[], reply: Json): { confirmed: Confirmation[]; pending?: Operation; missing?: Missing } {
  const raw = reply.operations;
  if (!Array.isArray(raw) || raw.length !== request.length) throw new Error('TASK_LOOKUP_FAILED');
  const expected = new Map(request.map(op => [op.operationId, op]));
  const confirmed: Confirmation[] = [];
  let pending: Operation | undefined;
  let missing: Missing | undefined;
  const ordered = new Map<string, Json>();
  for (const value of raw) {
    if (!record(value) || typeof value.operationId !== 'string' || ordered.has(value.operationId)) throw new Error('TASK_LOOKUP_FAILED');
    ordered.set(value.operationId, value);
  }
  // 响应顺序不是执行顺序；未决定位以原始派发顺序为准，不能覆盖前面已确认的事实。
  for (const original of request) {
    const value = ordered.get(original.operationId);
    if (!record(value) || typeof value.operationId !== 'string') throw new Error('TASK_LOOKUP_FAILED');
    const op = expected.get(value.operationId);
    if (!op || !Array.isArray(value.tasks)) throw new Error('TASK_LOOKUP_FAILED');
    expected.delete(op.operationId);
    if (value.status === 'UNCONFIRMED') {
      if (value.tasks.length || (value.code !== 'TASK_NOT_FOUND' && value.code !== 'OPERATION_UNCONFIRMED')) throw new Error('TASK_LOOKUP_FAILED');
      missing ??= { error: value.code, operation: op };
      continue;
    }
    if (value.status !== 'CONFIRMED') throw new Error('TASK_LOOKUP_FAILED');
    const seen = new Set<string>();
    const item: Confirmation = { operationId: op.operationId, status: value.status, tasks: [] };
    for (const task of value.tasks) {
      if (!record(task) || !valid(task.taskId) || !status(task.status) || seen.has(task.taskId) ||
          (op.taskIds.length && !op.taskIds.includes(task.taskId))) throw new Error('TASK_LOOKUP_FAILED');
      seen.add(task.taskId);
      item.tasks.push({ taskId: task.taskId, status: task.status });
    }
    if (op.taskIds.some(id => !seen.has(id))) throw new Error('TASK_LOOKUP_FAILED');
    if (op.userTaskId || value.userTaskId !== undefined) {
      if (seen.size || !valid(value.userTaskId) || (op.userTaskId && op.userTaskId !== value.userTaskId) ||
          !status(value.userTaskStatus)) throw new Error('TASK_LOOKUP_FAILED');
      item.userTaskId = value.userTaskId;
      item.userTaskStatus = value.userTaskStatus;
      if (value.userTaskQueueId !== undefined) {
        if (!valid(value.userTaskQueueId)) throw new Error('TASK_LOOKUP_FAILED');
        item.userTaskQueueId = value.userTaskQueueId;
      }
    }
    if (item.userTaskStatus === 'RUNNING' || item.tasks.some(task => task.status === 'RUNNING')) {
      pending ??= { ...op, taskIds: item.tasks.map(task => task.taskId), userTaskId: item.userTaskId };
    }
    confirmed.push(item);
  }
  if (expected.size) throw new Error('TASK_LOOKUP_FAILED');
  return { confirmed, pending, missing };
}
