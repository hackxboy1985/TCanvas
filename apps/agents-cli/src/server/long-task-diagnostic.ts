import { publicFact } from './long-task-events.js';
import type { Phase, Trace, Tracking } from './long-task-operations.js';
import type { DETERMINISTIC_STOP_CODES } from './long-task-protocol.js';
import type { Json, Row } from './long-task-types.js';

/** 仅在生成说明时标注来源，不信任正文中的前缀；空白仍表示无有效说明。 */
export function agentMessage(text: string): string {
  return text.trim() ? `Agent:${text}` : text;
}

/** CLI 诊断在拼接可选字段前就计入来源长度。 */
export function cliMessage(text: string): string {
  return `CLI:${text}`;
}

/** 仅翻译协议确定的停止事实；模型不可用并不证明网络故障或业务失败。 */
const reasons = {
  STEP_LIMIT: '本轮执行步数已达上限', TURN_LIMIT: '任务执行轮数已达上限', DEADLINE: '已到任务截止时间，系统停止执行',
  MODEL_INPUT_LIMIT: '模型输入超出限制', INVALID_MODEL_BUDGET: '模型预算配置无效', INVALID_LIMITS: '执行额度配置无效',
  TOOL_LIMIT: '操作调用已超出限制', TOOL_DENIED: '操作未获授权', INVALID_TOOL_ARGS: '操作参数格式无效',
  INVALID_TOOL_CALL: '模型返回的操作请求格式无效', INVALID_TURN: '执行轮次信息无效', INVALID_GRANT: '授权信息无效',
  INVALID_CATALOG: '操作目录格式无效', INVALID_TOOL: '操作定义无效', INVALID_DECISION: '模型返回的决策格式不符合要求',
  INVALID_CONFIRMATION: '模型未按要求确认本轮事件编号', FAIL_REVIEW_INVALID: '失败复核未通过，纠正次数已用尽',
  INVALID_WAIT: '等待请求无效', INVALID_TIMER: '定时等待参数无效', INVALID_ENVELOPE: '模型响应结构无效',
  INVALID_COMPLETION: '模型回复格式无效', CREDIT_INSUFFICIENT: '可用额度不足', RESPONSE_LIMIT: '响应大小超出限制',
  TRUNCATED: '模型回复被截断', CONTENT_FILTER: '模型回复触发内容过滤', MODEL_UNAVAILABLE: '未取得可用的模型回复',
  CATALOG_UNAVAILABLE: '未能获取可用的操作目录', OPERATION_UNCONFIRMED: '无法确认操作是否受理',
  TASK_NOT_FOUND: '未查到关联任务', TASK_LOOKUP_FAILED: '无法核实关联任务状态', TASK_WAIT_TIMEOUT: '等待关联任务超时',
  SESSION_EVENT_FAILED: '会话事件上报失败', TURN_CLOSE_UNCONFIRMED: '无法确认本轮是否已关闭',
  LEASE_EXPIRED: '本轮执行租约已到期', TURN_FAILED: '本轮执行异常中断', DELIVERY_UNCONFIRMED: '无法确认交付结果',
  AGENT_FAILED: '智能体已提交失败决策，未提供有效说明',
} satisfies Record<typeof DETERMINISTIC_STOP_CODES[number] | 'AGENT_FAILED', string>;

const phases: Record<Phase, string> = {
  TOOL_DISPATCH: '发送操作请求', TOOL_RECEIPT: '接收操作回执', SESSION_EVENT: '上报会话事件', MODEL: '模型交互',
  RUNTIME: '任务调度', CATALOG: '获取操作目录', DELIVERY: '核对交付', TURN_CLOSE: '关闭执行轮次',
};

const states: Partial<Record<Row['status'], string>> = {
  READY: '等待执行', WAITING: '等待任务通知', WAITING_TIMER: '定时等待', REGISTERING: '注册等待通知',
  VERIFYING: '核验交付', CHECKING: '核对操作结果',
};

/** 仅用明确的执行位置、公开编号和已脱敏的最近进度，不引用原始异常、工具名称或参数。 */
export function frameworkDiagnostic(reason: string, row: Row, trace: Trace, tasks: unknown, progress?: Json, checkExpired = false) {
  const tracking = row.status === 'CHECKING' ? row.data.checking as Tracking | undefined : row.tracking;
  // 查账通过后按原故障停止；只有查账自身失败才展示核对阶段。
  const originalFailure = row.status === 'CHECKING' && reason === row.data.checkReason;
  const phase = (originalFailure ? undefined : states[row.status]) ?? (Object.hasOwn(phases, trace.phase) ? phases[trace.phase] : undefined);
  const parts: string[] = [Object.hasOwn(reasons, reason) ? reasons[reason as keyof typeof reasons] : reasons.TURN_FAILED];
  if (checkExpired) parts.unshift(reasons.DEADLINE);
  if (phase) parts.push(`阶段：${phase}`);
  const { modelNumber, toolNumber, modelHttpStatus, modelRequestFailure, modelBodyFailure, modelTransportRetries } = tracking ?? {};
  const modelFailure = (reason === 'TURN_FAILED' || reason === 'MODEL_UNAVAILABLE') && trace.phase === 'MODEL';
  if (modelFailure) {
    if (modelRequestFailure === 'TIMEOUT') parts.push(modelBodyFailure ? '模型响应正文读取超时' : '模型请求超时');
    if (modelRequestFailure === 'DISCONNECTED') parts.push(modelBodyFailure ? '模型响应正文连接断开' : '模型连接断开');
    if (modelRequestFailure === 'NO_RESPONSE') parts.push('模型请求未收到响应');
  }
  if (reason === 'MODEL_UNAVAILABLE' && modelHttpStatus !== undefined && Number.isInteger(modelHttpStatus) &&
      modelHttpStatus >= 400 && modelHttpStatus <= 599) parts.push(`模型服务响应码：${modelHttpStatus}`);
  if (modelFailure && (modelRequestFailure !== undefined || modelHttpStatus !== undefined) &&
      modelTransportRetries !== undefined && Number.isSafeInteger(modelTransportRetries) && modelTransportRetries >= 0) {
    parts.push(`本轮模型通信已重试 ${modelTransportRetries} 次`);
  }
  if (modelNumber && Number.isSafeInteger(modelNumber) && modelNumber > 0) parts.push(`本轮模型请求序号：${modelNumber}`);
  if (toolNumber && Number.isSafeInteger(toolNumber) && toolNumber > 0) parts.push(`本轮操作序号：${toolNumber}`);
  const ids = new Set<string>();
  for (const source of [trace.taskIds, [trace.userTaskId], tasks]) {
    if (!Array.isArray(source)) continue;
    for (const id of source) {
      if (publicFact(id, []) && /^[a-zA-Z0-9_:-]+$/u.test(id)) ids.add(id);
    }
  }
  // 按说明的公开长度预算添加完整字段，不截断编号或进度造成歧义。
  let text = cliMessage(parts.join('；'));
  const append = (detail: string) => {
    const next = `${text}；${detail}`;
    if (next.length < 200) text = next;
  };
  const [first, ...others] = ids;
  if (first) append(`关联任务号：${first}`);
  if (publicFact(progress?.status, [])) append(`最近上报进度：${progress.status}`);
  for (const id of others) append(`关联任务号：${id}`);
  return `${text}。`;
}
