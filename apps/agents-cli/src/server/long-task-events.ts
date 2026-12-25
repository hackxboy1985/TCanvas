import type { ToolCall } from '../types/index.js';
import { eventContent, publicText, SessionCallbackError } from './background-events.js';
import { hostRequest, HOST_ROOT, type Peer } from './long-task-http.js';
import type { Json, Scope } from './long-task-types.js';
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
  return async (role: Role, seq: number, text: string, call?: ToolCall) => {
    signal.throwIfAborted();
    try {
      const content = eventContent(text, secrets, role);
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
      if (reply.accepted !== true) throw new SessionCallbackError('SESSION_EVENT_UNCONFIRMED');
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SessionCallbackError) throw error;
      throw new SessionCallbackError('SESSION_EVENT_FAILED');
    }
    signal.throwIfAborted();
  };
}

/** 最终事件只投影公开动作及文案，证据、等待配置与模型额外字段只供运行层消费。 */
export function publicDecision({ action, progress, question, reason }: Json): string {
  return JSON.stringify({ action,
    ...(typeof progress === 'string' ? { progress } : {}),
    ...(action === 'WAIT_USER' ? { question } : {}),
    ...(action === 'FAIL' ? { reason } : {}),
  });
}

/** 只传递协议错误码，异常正文、响应体和模型原文不进入日志。 */
export function eventErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return /^(?:INVALID_(?:ENVELOPE|COMPLETION|DECISION|TOOL_CALL|TOOL_ARGS|RECEIPT)|TRUNCATED|CONTENT_FILTER|RESPONSE_LIMIT|STEP_LIMIT|TOOL_DENIED|TOOL_LIMIT|MODEL_UNAVAILABLE|OPERATION_UNKNOWN|UNAVAILABLE)$/u.test(code)
    ? code : 'TURN_FAILED';
}
