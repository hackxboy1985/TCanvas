import { parseCalls } from './background-tools.js';
import type { RemoteToolDefinition } from '../types/index.js';
import type { Json } from './long-task-types.js';
import { FAIL_REVIEW_BLOCKERS, isFailReviewBlocker } from './long-task-blockers.js';

/** 两类纠正各自限次，同时占用执行器原有的总纠正额度。 */
export const recoveryLimit = 3;
const safety = '仅限当前目录和用户原授权，不增加费用授权，不绕过审核。禁止重派已成功、已受理、未确认或明确不可重试的操作；未知结果只能查账。';
export const fixArguments = 'INVALID_TOOL_ARGS：上一批工具参数解析失败，整批均未执行。按工具定义重写该批，function.arguments 必须是合法 JSON 对象字符串，数值有限。保留此前真实回执。' + safety;
export const reviewFailure = '上次 FAIL 暂未采纳。依据原目标和真实回执重新决策，优先安全重查或修正后再决策；不得原样重复 FAIL。' + safety +
  '再次 FAIL 必须在顶层提供非空 errMsg（1–200 字符，用当前语言写清已核实的业务原因或缺口，不得写凭据），否则不会被采纳。' +
  `查询时在 progress.purpose 给出简短公开的复核目的；最终 reason 按 locale 概括最新事实。没有新的已核实结果且不能安全执行时不要强行调用工具；复核后 FAIL 须附 failReview:{"blocker":"NO_SAFE_ACTION","evidence":"具体事实依据，不复述原因"}，blocker 只能是 ${FAIL_REVIEW_BLOCKERS.join('、')}。不得编造依据。`;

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
    // 同一份参数用于模型历史、事件、操作号和派发；整批转换成功后才能登记调用号。
    batch?.toolCalls.forEach((call, index) => {
      const properties = tools.find(tool => tool.name === call.name)?.parameters.properties;
      if (!object(properties)) return;
      try {
        call.arguments = preciseArguments(call.arguments, properties);
      } catch {
        throw new InvalidToolArguments(index + 1, call.name);
      }
    });
    if (batch) for (const call of batch.toolCalls) ids.add(call.id);
    return batch;
  } catch (error) {
    if (error instanceof InvalidToolArguments) throw error;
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

/** 只识别宿主明确声明的安全正整数与十进制字符串双类型，不根据字段名推断。 */
function decimalAlternative(field: unknown): boolean {
  if (!object(field) || !Array.isArray(field.anyOf)) return false;
  const choices = field.anyOf.filter(object);
  return choices.some(item => item.type === 'integer' && item.minimum === 1 && item.maximum === Number.MAX_SAFE_INTEGER) &&
    choices.some(item => item.type === 'string' && typeof item.pattern === 'string' &&
      /^\^\[1-9\]\[0-9\](?:\*|\{0,\d+\})\$$/u.test(item.pattern));
}

/** 解析器按子节点优先回调；仅选取持有者为根对象的原始数字词法，不能从舍入值反推。 */
function preciseArguments(text: string, properties: Json): string {
  const fields = new Set(Object.keys(properties).filter(key => decimalAlternative(properties[key])));
  if (!fields.size) return text;
  const candidates: { parent: Json; key: string; source?: string }[] = [];
  const args: Json = JSON.parse(text, function (this: Json, key: string, value: unknown, context?: { source?: string }) {
    if (fields.has(key) && typeof value === 'number' && value > Number.MAX_SAFE_INTEGER) {
      candidates.push({ parent: this, key, source: context?.source });
    }
    return value;
  });
  let changed = false;
  for (const { parent, key, source } of candidates) {
    if (parent !== args) continue;
    if (!source || !/^[1-9][0-9]*$/u.test(source)) throw new Error('INVALID_TOOL_ARGS');
    args[key] = source;
    changed = true;
  }
  if (!changed) return text;
  // 重写后仍会经过普通 JSON 解析，不能把其他字段或嵌套中的不安全整数按舍入值派发。
  return JSON.stringify(args, (_key, value: unknown) => {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error('INVALID_TOOL_ARGS');
    return value;
  });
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
  return isFailReviewBlocker(blocker) &&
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
