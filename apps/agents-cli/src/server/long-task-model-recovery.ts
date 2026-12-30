import { z } from 'zod';
import type { Json } from './long-task-types.js';

/** 仅接收计量代理签发的单源请求错误；额外诊断、供应商文案和未知参数不进入模型。 */
const rejection = z.object({
  type: z.literal('canvas_agent_llm_proxy_error'),
  upstreamStatus: z.literal(400),
  reasonCode: z.enum(['CONTEXT_LENGTH_EXCEEDED', 'TOKEN_LIMIT', 'INVALID_REQUEST', 'UNKNOWN_ERROR', 'UNREADABLE_ERROR_BODY']),
  param: z.enum(['model', 'messages', 'tools', 'tool_call_id', 'reasoning_content', 'max_tokens', 'temperature', 'top_p', 'stream']).optional(),
}).transform(({ upstreamStatus, reasonCode, param }) => ({ upstreamStatus, reasonCode, param }));

export type ModelErrorFact = z.infer<typeof rejection> | { reasonCode: 'MODEL_INPUT_LIMIT' };
export type ModelErrors = { modelError: ModelErrorFact; localError?: { reasonCode: 'MODEL_INPUT_LIMIT' } };

/** 外层状态与内层结构同时匹配才允许纠偏，不从自由文本、响应头或其他字段推断。 */
export function modelRejection(status: number, error: unknown) {
  if (status !== 502) return;
  const parsed = rejection.safeParse(error);
  if (parsed.success) return parsed.data;
}

/** 仅保留引用和执行状态；不将原始地址、旧交付正文或嵌套工具大字段带入纠偏。 */
function fields(value: unknown, keys: string[]): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, (value as Json)[key]]));
}

/** 生成本轮临时用户消息。原始目标、限制、续跑指令、未消费事件、已查账操作及验收缺口不丢弃。 */
export function recoveryMessage(task: Json, refs: Json, continuation: Json, errors: ModelErrors,
  taskIds: Set<string>, operations: Json[], progress: Json, toolsAvailable: boolean, review?: string): Json {
  const { nodes, deliveryEvidence, mp4Url, ...contextRefs } = refs;
  if (Array.isArray(nodes)) {
    contextRefs.nodes = nodes.map(node => fields(node, ['nodeId', 'taskId', 'assetId', 'kind', 'shotIndex', 'status']));
  }
  const { flow, output, progress: previous, ...rest } = continuation;
  const prior = fields(output, ['action', 'wait']);
  const instruction = 'modelError 只表示模型请求失败，不代表业务失败或新增授权。按原约束重新决策。' +
    '省略了画布、原始工具历史和部分旧输出；需要时仅用已授权只读工具重新获取。' +
    'operations 为本轮回执摘要，taskIds 来自这些回执；受理、计划、旧状态和省略均不证明成功，禁止重派已执行、已受理或未确认操作。' +
    (toolsAvailable ? '' : '本次禁止调用工具，只输出 WAIT、COMPLETE 或 FAIL 决策。');
  return { role: 'user', content: JSON.stringify({ ...task, contextRefs,
    continuation: { ...rest, progress: fields(previous, ['plan', 'status', 'todo']), output: prior },
    ...errors, taskIds: [...taskIds], operations, progress, instruction, review }) };
}
