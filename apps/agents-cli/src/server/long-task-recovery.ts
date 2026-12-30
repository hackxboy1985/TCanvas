import { parseCalls } from './background-tools.js';
import type { RemoteToolDefinition } from '../types/index.js';
import type { Json } from './long-task-types.js';

/** 两类纠正各自限次，同时占用执行器原有的总纠正额度。 */
export const recoveryLimit = 3;
const safety = '仅限当前目录和用户原授权，不增加费用授权，不绕过审核。禁止重派已成功、已受理、未确认或明确不可重试的操作；未知结果只能查账。';
export const fixArguments = 'INVALID_TOOL_ARGS：上一批工具参数解析失败，整批均未执行。按工具定义重写该批，function.arguments 必须是合法 JSON 对象字符串，数值有限。保留此前真实回执。' + safety;
export const reviewFailure = '上次 FAIL 暂未采纳。依据原目标和真实回执重新决策，优先安全重查或修正后再决策；不得原样重复 FAIL。' + safety +
  '查询时在 progress.purpose 给出简短公开的复核目的；最终 reason 按 locale 概括最新事实。没有新的已核实结果且不能安全执行时不要强行调用工具；复核后 FAIL 须附 failReview:{"blocker":"NO_SAFE_ACTION","evidence":"具体事实依据，不复述原因"}，blocker 只能是 AUTHORIZATION、CONTENT_POLICY 或 NO_SAFE_ACTION。不得编造依据。';

/** 只携带已授权工具和批内序号，不保留原参数、调用号或底层解析异常。 */
export class InvalidToolArguments extends Error {
  constructor(readonly position: number, readonly tool: string) {
    super('INVALID_TOOL_ARGS');
  }
}

/** 在临时集合上校验。参数错误可能遮住批尾越权、重复号等错误，先用空参数复核全批元数据。 */
export function parseTurnCalls(raw: Json, tools: RemoteToolDefinition[], ids: Set<string>) {
  const staged = new Set(ids);
  try {
    const batch = parseCalls(raw, tools, staged);
    if (batch) for (const call of batch.toolCalls) ids.add(call.id);
    return batch;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'INVALID_TOOL_ARGS') throw error;
    const choice: Json = (raw.choices as Json[])[0];
    const message = choice.message as Json;
    const calls = (message.tool_calls as unknown[]).map(call => object(call) && object(call.function)
      ? { ...call, function: { ...call.function, arguments: '{}' } } : call);
    const checked = parseCalls({ ...raw, choices: [{ ...choice, message: { ...message, tool_calls: calls } }] }, tools, new Set(ids));
    // parseCalls 只在每项参数通过后登记编号，临时集合的增量即首个错误下标。
    const index = staged.size - ids.size;
    const invalid = checked?.toolCalls[index];
    if (!invalid) throw error;
    throw new InvalidToolArguments(index + 1, invalid.name);
  }
}

function object(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 仅采信真实业务回执中的布尔标记；不从错误文案猜测，也不授予自动重派权。 */
export function retryableReceipt(content: string, data: Json): boolean {
  if (data.retryable === true) return true;
  let detail: unknown;
  try { detail = JSON.parse(content); } catch { return false; }
  return object(detail) && detail.retryable === true;
}

export const retryableGuidance = '回执明确可重试，不能直接宣告失败。请分析原因和修复条件，仅在原授权、费用及安全限制内决定是否安全重试，禁止重复派发已受理或未确认的操作。';

/** 仅校验二次决策结构，具体业务阻碍由模型结合宿主事实复核，不用文案关键词推断。 */
export function reviewed(decision: Json, original: string): boolean {
  const review = decision.failReview;
  if (!object(review)) return false;
  const { blocker, evidence } = review;
  return (blocker === 'AUTHORIZATION' || blocker === 'CONTENT_POLICY' || blocker === 'NO_SAFE_ACTION') &&
    typeof evidence === 'string' && !!evidence.trim() && evidence.trim() !== original && evidence.trim() !== decision.reason;
}

/** 只依据校验后的宿主回执判断未派发，字段缺失、类型冲突或已有关联任务均保持防重。 */
export function pendingRejection(content: string, data: Json): boolean {
  if (data.kind !== 'REJECTED' || !Array.isArray(data.tasks) || data.tasks.length ||
      'userTaskId' in data || 'taskId' in data || (data.retryable !== undefined && data.retryable !== true) ||
      (data.accepted !== undefined && data.accepted !== false) || (data.pending !== undefined && data.pending !== true) ||
      (data.status !== undefined && data.status !== 'NOT_SUBMITTED')) return false;
  let detail: unknown;
  try { detail = JSON.parse(content); } catch { return false; }
  return object(detail) && detail.status === 'NOT_SUBMITTED' && detail.accepted === false && detail.pending === true &&
    !('taskId' in detail) && !('userTaskId' in detail) && (detail.retryable === undefined || detail.retryable === true);
}

/** 受理、拒绝、在途与未知均不是已核实的新结果。 */
export function confirmedResult(content: string, data: Json): boolean {
  const terminal = (state: unknown) => state === 'SUCCESS' || state === 'FAILED' || state === 'CANCELLED';
  if (data.kind !== 'RESULT' || data.pending === true || (data.userTaskId && !terminal(data.userTaskStatus)) ||
      (Array.isArray(data.tasks) && data.tasks.some(task => !object(task) || !terminal(task.status)))) return false;
  let detail: unknown;
  try { detail = JSON.parse(content); } catch { return false; }
  return object(detail) && Object.keys(detail).length > 0 && detail.pending !== true &&
    (detail.status === undefined || terminal(detail.status)) && detail.kind !== 'UNKNOWN';
}
