import type { ToolCall } from '../types/index.js';
import { eventContent, publicText, SessionCallbackError } from './background-events.js';
import { hostRequest, HOST_ROOT, type Peer } from './long-task-http.js';
import type { Json, Scope } from './long-task-types.js';
import { safeContext, failureContext } from './long-task-review-context.js';
import type { Outcome } from './long-task-stop.js';

/** 框架状态与工具过程共用唯一日志入口，但不要求仍然有效的工具目录。 */
export async function reportFrameworkStop(peer: Peer, scope: Scope, event: Outcome, signal: AbortSignal) {
  const { runId, sessionId, attemptId, claimVersion, eventId, at, status, errorCode } = event;
  const reply = await hostRequest(peer, scope, 'POST', HOST_ROOT + '/session/events', {
    runId, sessionId, attemptId, claimVersion,
    events: [{ type: 'FRAMEWORK_STOP', id: eventId, role: 'status', at, status, errorCode,
      ...event.trace, ...(event.sealPending ? { sealPending: true } : {}) }],
  }, signal);
  if (reply.accepted !== true) throw new SessionCallbackError('SESSION_EVENT_UNCONFIRMED');
}

type Role = Exclude<Parameters<typeof eventContent>[2], 'progress'>;

/** 一次只发送一个公开事件。宿主未明确确认时禁止继续执行或再报错误事件。 */
export function longTaskEvents(peer: Peer, scope: Scope, identity: Json, signal: AbortSignal, modelToken: string) {
  const credentials = [peer.hostToken, peer.token, modelToken];
  const secrets = typeof identity.catalogDigest === 'string' && identity.catalogDigest
    ? [...credentials, identity.catalogDigest] : credentials;
  return async (role: Role, seq: number, text: string | ReturnType<typeof publicDecision>, call?: ToolCall,
                requireRecord = false) => {
    signal.throwIfAborted();
    try {
      const content = typeof text === 'string' ? eventContent(text, secrets, role) : text(secrets);
      if (role === 'assistant' && !content.trim()) return;
      // 身份不允许替换；命中真实凭据时直接拒发。授权引用只允许出现在请求外层。
      if (Object.values(identity).some(value => typeof value === 'string' && credentials.some(key => value.includes(key))) ||
          (call && [call.id, call.name].some(value => publicText(value) !== value || secrets.some(key => value.includes(key))))) {
        throw new SessionCallbackError('SESSION_EVENT_SECRET');
      }
      const event = { id: role + ':' + seq, role, at: Date.now(), content,
        ...(role === 'error' ? { errorCode: content } : {}),
        ...(call ? { callId: call.id, tool: call.name } : {}) };
      const reply = await hostRequest(peer, scope, 'POST', HOST_ROOT + '/session/events', { ...identity, events: [event] }, signal);
      // 失败证据必须由宿主确认已按本次尝试、本条事件留存；普通接收确认不能替代。
      if (reply.accepted !== true || (requireRecord && (reply.recordedEventId !== event.id || reply.attemptId !== identity.attemptId))) {
        throw new SessionCallbackError('SESSION_EVENT_UNCONFIRMED');
      }
      signal.throwIfAborted();
      return content;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SessionCallbackError) throw error;
      throw new SessionCallbackError('SESSION_EVENT_FAILED');
    }
  };
}

const maxItems = 12;
const maxText = 200;

export type ReviewField = 'reason' | 'gap' | 'evidence' | 'requiredFix';
export const reviewRules = {
  EMPTY: '请补齐非空说明', TOO_LONG: '请缩短至 200 个 UTF-16 代码单元以内', MULTILINE: '请合并为单行',
  LINK: '请用文字说明具体事实，不能仅给链接', CREDENTIAL: '请移除凭据或认证字段',
  RESERVED_FORMAT: '请改为普通文本，不含保留标签、参数或控制符', OTHER_FORMAT: '请检查首尾空白和摘要格式',
} as const;
export type ReviewRule = keyof typeof reviewRules;

/** 对外摘要和复核诊断共用相同的格式匹配，诊断不携带命中内容。 */
function formatRule(text: string, allowToolName = false): ReviewRule | undefined {
  if (/[\r\n]/u.test(text)) return 'MULTILINE';
  if (/(?:bearer|authorization|secret|password|cookie|token|api[_ -]?key)\b|\bsk-|密码|密钥/iu.test(text)) return 'CREDENTIAL';
  if (/\/\/|%[a-f0-9]{2}|(?:https?|data|file|mailto):|\.[a-z]{2,}/iu.test(text)) return 'LINK';
  if (/[{}[\]<>\\=`]|\p{Cs}|\p{Cf}|\p{Cc}|(?:reasoning|thinking|arguments|prompt)\b|思维链/iu.test(text) ||
      !allowToolName && /(?:gycanvas|tapcanvas)_/iu.test(text)) return 'RESERVED_FORMAT';
}

/** 只允许单行公开摘要，不展开嵌套对象、序列化参数、私有标签、密钥或链接。 */
function summary(value: unknown, secrets: string[], allowToolName = false): string {
  if (typeof value !== 'string') return '';
  let text = publicText(value);
  for (const key of secrets) if (key) text = text.replaceAll(key, '…');
  text = text.replace(/\bBearer\s+[^\s]+/giu, '…');
  return formatRule(text, allowToolName) ? '' : text.trim();
}

/** 严格证据不允许经脱敏或裁剪后变成另一条事实。 */
export function publicFact(value: unknown, secrets: string[]): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxText && summary(value, secrets) === value;
}

/** 业务流程由模型按同轮计划说明，可提到工具名；只填任一授权工具名由失败复核的全量授权集合拒绝。 */
export function publicWorkflow(value: unknown, secrets: string[]): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxText && summary(value, secrets, true) === value;
}

/** 仅在公开校验失败后定位原因，不更改原有准入条件。 */
export function rejectedRule(value: unknown, secrets: string[]): ReviewRule {
  if (typeof value !== 'string' || !value.trim()) return 'EMPTY';
  if (value.length > maxText) return 'TOO_LONG';
  if (secrets.some(key => key && value.includes(key))) return 'CREDENTIAL';
  return formatRule(value) ?? 'OTHER_FORMAT';
}

/** 与 Java LensFailureReview.parse 对齐：仅投影复核白名单及已匹配的宿主上下文。 */
const failReviewBlockers: readonly string[] = ['AUTHORIZATION', 'TASK_FAILED', 'NO_SAFE_ACTION'];
const failReviewSources: readonly string[] = ['RESULT', 'REJECTED', 'NO_READ_TOOL'];

/** 只投影已核实的 failReview 白名单字段；文本走 publicFact 限长脱敏，不合法整项省略。 */
function publicFailReview(value: unknown, secrets: string[]): Json | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const review = value as Json;
  const { blocker, source, gap, evidence, requiredFix, operationId } = review;
  if (typeof blocker !== 'string' || !failReviewBlockers.includes(blocker)) return undefined;
  if (typeof source !== 'string' || !failReviewSources.includes(source)) return undefined;
  if (!publicFact(gap, secrets) || !publicFact(evidence, secrets) || !publicFact(requiredFix, secrets)) return undefined;
  if (new Set([gap, evidence, requiredFix]).size !== 3) return undefined;
  if (source === 'NO_READ_TOOL') {
    if (blocker !== 'NO_SAFE_ACTION' || operationId !== undefined) return undefined;
    return { blocker, source, gap, evidence, requiredFix };
  }
  if (typeof operationId !== 'string' || !/^[a-f0-9]{64}$/u.test(operationId)) return undefined;
  if (review.context === undefined) {
    if (blocker === 'AUTHORIZATION' && source !== 'REJECTED') return undefined;
    if (blocker === 'TASK_FAILED' && source !== 'RESULT') return undefined;
  }
  // 工具键只供宿主内部核账，对外中文名由宿主投影；不接受额外文本。
  const context = safeContext(review.context, secrets);
  if (review.context !== undefined && (!context || !failureContext(context) || (source === 'REJECTED') !== (context.status === 'REJECTED'))) return;
  // 新协议只在已对齐真实回执的正式失败上附加业务环节；旧协议不扩展字段。
  if (context && (!publicWorkflow(review.workflow, secrets) || review.workflow === context.tool)) return;
  return { blocker, source, gap, evidence, requiredFix, operationId, ...(context ? { context, workflow: review.workflow } : {}) };
}

/** 延迟至上报时注入实际凭据，避免先裁剪再脱敏泄露凭据前缀。 */
export function publicDecision({ action, progress, reason, failReview }: Json) {
  return (secrets: string[]) => {
    if (action !== 'FAIL' && action !== 'WAIT' && action !== 'COMPLETE') throw new Error('INVALID_DECISION');
    const { field, list, truncated } = publicFields(secrets);
    const result: Json = { action };
    if (typeof progress === 'string') result.progress = field(progress);
    else if (progress && typeof progress === 'object' && !Array.isArray(progress)) {
      const source = progress as Json;
      const visible: Json = {};
      if ('plan' in source) visible.plan = list(source.plan);
      if ('status' in source) visible.status = field(source.status);
      if ('todo' in source) visible.todo = list(source.todo);
      if (Object.keys(visible).length) result.progress = visible;
    }
    if (action === 'FAIL') {
      result.reason = field(reason);
      // 核实后的阻断记录随最终 assistant 事件持久化；按 Java parse 白名单脱敏限长后输出。
      if (failReview !== undefined) {
        const visible = publicFailReview(failReview, secrets);
        if (visible) result.failReview = visible;
        else field('');
      }
    }
    if (truncated()) result.truncated = true;
    // 最多 26 个字段值，每个 UTF-16 单元转义最多占两位（控制字符和孤立代理已拒绝）。
    return JSON.stringify(result);
  };
}

/** 计划和最终决策共享相同的公开字段限制。 */
function publicFields(secrets: string[]) {
  let truncated = false;
  const field = (raw: unknown) => {
    const text = summary(raw, secrets);
    if (text.length > maxText || !text) truncated = true;
    return text.slice(0, maxText).replace(/[\uD800-\uDBFF]$/u, '') || undefined;
  };
  const list = (raw: unknown) => {
    if (!Array.isArray(raw)) { truncated = true; return undefined; }
    if (raw.length > maxItems) truncated = true;
    const items = raw.slice(0, maxItems).map(field).filter(Boolean);
    return items.length || !raw.length ? items : undefined;
  };
  return { field, list, truncated: () => truncated };
}

/** 只读模型明确给出的公开计划，不把任意助手文本或工具参数当成摘要。 */
export function publicPlan(batch: number, text: string) {
  let progress: Json = {};
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const raw = (value as Json).progress;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) progress = raw as Json;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return (secrets: string[]) => {
    const { field, list, truncated } = publicFields(secrets);
    const plan = 'plan' in progress ? list(progress.plan) : undefined;
    const purpose = 'purpose' in progress ? field(progress.purpose) : undefined;
    const todo = 'todo' in progress ? list(progress.todo) : undefined;
    return JSON.stringify({ action: 'PLAN', batch, progress: { plan, purpose, todo },
      summaryMissing: !plan?.length || !purpose || !todo, ...(truncated() ? { truncated: true } : {}) });
  };
}

/** 仅报告已校验回执的关联事实，编号有风险时整项省略，不能截短冒充其他编号。 */
export function publicReceipt(batch: number, step: number, callId: string, operationId: string,
                              kind: 'RESULT' | 'REJECTED' | 'ACCEPTED' | 'REPLAY', taskIds: string[]) {
  return (secrets: string[]) => {
    const safe = (id: string) => /^[a-zA-Z0-9_:-]{1,256}$/u.test(id) && summary(id, secrets) === id;
    const ids = taskIds.slice(0, maxItems).filter(safe);
    const truncated = !safe(callId) || !safe(operationId) || ids.length !== taskIds.length;
    return JSON.stringify({ action: 'RECEIPT', batch, step, kind, taskIds: ids,
      callId: safe(callId) ? callId : undefined, operationId: safe(operationId) ? operationId : undefined,
      ...(truncated ? { truncated: true } : {}) });
  };
}

/** 只传递协议错误码，异常正文、响应体和模型原文不进入日志。 */
export function eventErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return /^(?:INVALID_(?:ENVELOPE|COMPLETION|DECISION|TOOL_CALL|TOOL_ARGS|RECEIPT)|TRUNCATED|CONTENT_FILTER|RESPONSE_LIMIT|STEP_LIMIT|TOOL_DENIED|TOOL_LIMIT|MODEL_UNAVAILABLE|OPERATION_UNKNOWN|TASK_LOOKUP_FAILED|UNAVAILABLE)$/u.test(code)
    ? code : 'TURN_FAILED';
}
