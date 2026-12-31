/** 长任务协议枚举集中定义；CLI 各模块共享这一份，不再各自散落字符串数组。 */
export const TASK_STATES = ['RUNNING', 'SUCCESS', 'FAILED', 'CANCELLED'] as const;
export type TaskState = typeof TASK_STATES[number];
export const TERMINAL_TASK_STATES = ['SUCCESS', 'FAILED', 'CANCELLED'] as const;

export const PHASES = ['TOOL_DISPATCH', 'TOOL_RECEIPT', 'SESSION_EVENT', 'MODEL', 'RUNTIME', 'CATALOG', 'DELIVERY', 'TURN_CLOSE'] as const;
export type Phase = typeof PHASES[number];
export const REVIEW_ISSUES = ['MISSING_FIELDS', 'INVALID_EVIDENCE', 'UNSAFE_CONTENT', 'NO_CONFIRMED_FACT'] as const;
export type ReviewIssue = typeof REVIEW_ISSUES[number];
export const REVIEW_FIELDS = ['reason', 'gap', 'evidence', 'requiredFix'] as const;
export const REVIEW_RULE_NAMES = ['EMPTY', 'TOO_LONG', 'MULTILINE', 'LINK', 'CREDENTIAL', 'RESERVED_FORMAT', 'OTHER_FORMAT'] as const;
export const REVIEW_SOURCES = ['RESULT', 'REJECTED'] as const;
export const REVIEW_CONTEXT_STATUSES = ['FAILED', 'CANCELLED', 'REJECTED', 'SUCCESS', 'RUNNING', 'UNKNOWN', 'ACCEPTED'] as const;
export const RECEIPT_KINDS = ['ACCEPTED', 'RESULT', 'REJECTED'] as const;
export const DECISION_ACTIONS = ['WAIT', 'FAIL', 'COMPLETE'] as const;
export const WAIT_MODES = ['ALL', 'ANY', 'TIMER'] as const;
export const WAIT_REASONS = ['TASK_ALL', 'TASK_ANY', 'TIMER', 'OPERATION_CHECK'] as const;
export type WaitReason = typeof WAIT_REASONS[number];
export const CONFIRMATION_ISSUES = ['NOT_ARRAY', 'DUPLICATE', 'NOT_DELIVERED'] as const;
export type ConfirmationIssue = typeof CONFIRMATION_ISSUES[number];

/** 可进入封权的确定框架停止码；未知网络异常不得冒充确定失败。 */
export const DETERMINISTIC_STOP_CODES = ['STEP_LIMIT', 'TURN_LIMIT', 'DEADLINE', 'MODEL_INPUT_LIMIT',
  'INVALID_MODEL_BUDGET', 'INVALID_LIMITS', 'TOOL_LIMIT', 'TOOL_DENIED', 'INVALID_TOOL_ARGS', 'INVALID_TOOL_CALL',
  'INVALID_TURN', 'INVALID_GRANT', 'INVALID_CATALOG', 'INVALID_TOOL', 'INVALID_DECISION', 'INVALID_CONFIRMATION',
  'FAIL_REVIEW_INVALID', 'INVALID_WAIT', 'INVALID_TIMER', 'INVALID_ENVELOPE', 'INVALID_COMPLETION', 'CREDIT_INSUFFICIENT',
  'RESPONSE_LIMIT', 'TRUNCATED', 'CONTENT_FILTER', 'MODEL_UNAVAILABLE', 'CATALOG_UNAVAILABLE', 'OPERATION_UNCONFIRMED',
  'TASK_NOT_FOUND', 'TASK_LOOKUP_FAILED', 'TASK_WAIT_TIMEOUT', 'SESSION_EVENT_FAILED', 'TURN_CLOSE_UNCONFIRMED',
  'LEASE_EXPIRED', 'TURN_FAILED', 'DELIVERY_UNCONFIRMED'] as const;

export const RUN_STATUSES = ['READY', 'RUNNING', 'CHECKING', 'REGISTERING', 'WAITING', 'WAITING_TIMER', 'WAITING_USER',
  'STOPPING', 'VERIFYING', 'UNKNOWN', 'CANCELLED', 'FAILED', 'SUCCESS'] as const;
export type Status = typeof RUN_STATUSES[number];

export const MODEL_ERROR_KINDS = ['invalid_request_error', 'authentication_error', 'permission_error',
  'rate_limit_error', 'rate_limit_exceeded', 'insufficient_quota', 'context_length_exceeded', 'model_not_found',
  'server_error', 'api_error', 'overloaded_error', 'timeout_error', 'invalid_api_key', 'content_filter',
  'canvas_agent_llm_proxy_error'] as const;

export const TRANSIENT_NETWORK_CODES = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'] as const;
