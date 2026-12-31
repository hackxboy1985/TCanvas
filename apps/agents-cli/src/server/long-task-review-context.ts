import { z } from 'zod';
import type { Json } from './long-task-types.js';
import { REVIEW_CONTEXT_STATUSES } from './long-task-protocol.js';

/** 标识符是宿主的有界不透明值，允许非数字和中文，不允许空白、控制字符或链接。 */
const identifier = z.string().min(1).max(256).refine(value =>
  !/[\s\p{Cc}\p{Cf}\p{Cs}]|\/\/|(?:https?|data|file|mailto):/iu.test(value));

/** 只接受宿主签发的定位字段，不从工具正文推断流程或提取自由文本。 */
const schema = z.object({
  step: z.number().int().positive().max(0x7fffffff),
  tool: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u),
  status: z.enum(REVIEW_CONTEXT_STATUSES),
  nodeId: identifier.optional(),
  taskId: identifier.optional(),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,95}$/u).optional(),
}).strict();
export type ReviewContext = z.infer<typeof schema>;
export type ContextSource = 'MATCHED' | 'LAST_RECEIPT';

/** 回读历史记录或发出审计事件时再次检查字段、类型和凭据。 */
export function safeContext(raw: unknown, secrets: string[] = []): ReviewContext | undefined {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return;
  const values = Object.values(parsed.data);
  if (values.some(value => typeof value === 'string' && secrets.some(key => key && value.includes(key)))) return;
  return parsed.data;
}

/** 本次实际授权的工具、步骤必须与签发回执一致，回放不得冒充最新定位。 */
export function receiptContext(data: Json, tool: string, step: number, secrets: string[]): ReviewContext | undefined {
  if (data.replayed === true) return;
  const context = safeContext(data.reviewContext, secrets);
  if (!context || context.tool !== tool || context.step !== step) return;
  if (data.kind === 'REJECTED' && context.status !== 'REJECTED') return;
  if (data.kind === 'ACCEPTED' && context.status !== 'ACCEPTED' && context.status !== 'RUNNING') return;
  if (Array.isArray(data.tasks) && data.tasks.length && !data.tasks.some(task => task?.taskId === context.taskId &&
      (task.status === context.status || context.status === 'ACCEPTED'))) return;
  return context;
}

/** 定位信息本身不构成证据；还须通过原有宿主签发、回执来源及批次校验。 */
export function failureContext(context: ReviewContext): boolean {
  if (!context.errorCode || ['UNKNOWN', 'FAILED'].includes(context.errorCode)) return false;
  return context.status === 'FAILED' || context.status === 'CANCELLED' || context.status === 'REJECTED';
}