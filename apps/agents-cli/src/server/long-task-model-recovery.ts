import { z } from 'zod';
import type { Json } from './long-task-types.js';
import { withoutPreviousConfirmation } from './long-task-confirmation.js';

/** 仅接收计量代理签发的单源请求错误；额外诊断、供应商文案和未知参数不进入模型。 */
const rejection = z.object({
  type: z.literal('canvas_agent_llm_proxy_error'),
  upstreamStatus: z.literal(400),
  reasonCode: z.enum(['CONTEXT_LENGTH_EXCEEDED', 'TOKEN_LIMIT', 'INVALID_REQUEST', 'UNKNOWN_ERROR', 'UNREADABLE_ERROR_BODY']),
  param: z.enum(['model', 'messages', 'tools', 'tool_call_id', 'reasoning_content', 'max_tokens', 'temperature', 'top_p', 'stream']).optional(),
}).transform(({ upstreamStatus, reasonCode, param }) => ({ upstreamStatus, reasonCode, param }));

export type ModelErrorFact = z.infer<typeof rejection> | { reasonCode: 'MODEL_INPUT_LIMIT' } | { reasonCode: 'MODEL_REFUSAL' };
export type ModelErrors = { modelError: ModelErrorFact; localError?: { reasonCode: 'MODEL_INPUT_LIMIT' } };

/** 外层状态与内层结构同时匹配才允许纠偏，不从自由文本、响应头或其他字段推断。 */
export function modelRejection(status: number, error: unknown) {
  if (status !== 502) return;
  const parsed = rejection.safeParse(error);
  if (parsed.success) return parsed.data;
}

/** 真超限才用此提示；由同轮 Agent 自行总结，不另外请求模型。 */
const resume = '模型输入超限不代表业务失败，不新增授权或计费许可。请自行核查缺失信息，必要时仅通过已授权只读工具查证；' +
  '结合原目标、已有进度和真实回执，在 progress 中总结已核实结果、未决事项和后续计划并接续决策。不得臆造或重派已执行、已受理或未确认的操作。';

/** 只去掉画布正文，原有用户约束、后续助手消息及配对回执不变。 */
export function withoutFlow(messages: Json[], task: Json, contextRefs: Json, source: Json, errors: ModelErrors, progress: Json): Json[] {
  const { flow, ...continuation } = source;
  return [messages[0], { role: 'user', content: JSON.stringify({ ...task, contextRefs,
    continuation: withoutPreviousConfirmation(continuation) }) }, ...messages.slice(2),
    { role: 'user', content: JSON.stringify({ ...errors, progress, instruction: '已省略 continuation.flow 画布正文。' + resume }) }];
}

/** 仅在必须压缩时投影引用和执行状态，不扩展大字段。 */
function fields(value: unknown, keys: string[]): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, (value as Json)[key]]));
}

/** 生成本轮临时用户消息。原始目标、限制、续跑指令、未消费事件、已查账操作及验收缺口不丢弃。 */
export function recoveryMessage(task: Json, refs: Json, continuation: Json, errors: ModelErrors,
  pendingFacts: ModelErrorFact[], taskIds: Set<string>, operations: Json[], progress: Json, toolsAvailable: boolean, review?: string): Json {
  // 深压替换了原提示；按脱敏枚举值去重，当前已单列的错误不再重复。
  const priorErrors = new Map(pendingFacts.map(fact => [JSON.stringify(fact), fact]));
  priorErrors.delete(JSON.stringify(errors.modelError));
  if (errors.localError) priorErrors.delete(JSON.stringify(errors.localError));
  const { nodes, deliveryEvidence, mp4Url, ...contextRefs } = refs;
  if (Array.isArray(nodes)) {
    contextRefs.nodes = nodes.map(node => fields(node, ['nodeId', 'taskId', 'assetId', 'kind', 'shotIndex', 'status']));
  }
  const { flow, output, progress: previous, ...rest } = continuation;
  const prior = fields(output, ['action', 'wait']);
  const instruction = '上下文已压缩，画布、旧输出或工具历史可能不完整。' + resume +
    'operations 是本轮回执摘要，taskIds 来自这些回执；受理、计划、旧状态和省略均不证明成功。' +
    (toolsAvailable ? '' : '本次禁止调用工具，只输出 WAIT、COMPLETE 或 FAIL 决策。');
  return { role: 'user', content: JSON.stringify({ ...task, contextRefs,
    continuation: { ...rest, progress: fields(previous, ['plan', 'status', 'todo']), output: prior },
    ...errors, previousModelErrors: priorErrors.size ? [...priorErrors.values()] : undefined,
    taskIds: [...taskIds], operations, progress, instruction, review }) };
}

/** 从近到远保留预算内的完整调用批次；不能只保留半批，也不把历史回放当作新证据。 */
export function recentBatches(messages: Json[], remainingBytes: number): Json[] {
  const batches: Json[][] = [];
  for (let i = messages.length - 1; i >= 2; i--) {
    const calls = messages[i].tool_calls;
    if (!Array.isArray(calls)) continue;
    const batch = messages.slice(i, i + 1 + calls.length);
    // 追加至非空 JSON 数组时，每条消息另占一个逗号。
    const bytes = Buffer.byteLength(JSON.stringify(batch)) - 1;
    if (bytes > remainingBytes) break;
    remainingBytes -= bytes;
    batches.unshift(batch);
  }
  return batches.flat();
}
