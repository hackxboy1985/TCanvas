import { z } from 'zod';
import type { Json } from './long-task-types.js';

/** 两个模板限额与 Java Integer、SQL INT 共用范围，不接受字符串或布尔值。 */
export const defaultLimit = 60;
export const longTaskLimit = z.number().int().min(defaultLimit).max(0x7fffffff);
export type RunLimits = Json & { maxSteps: number; maxTurns: number };
const fields = z.object({ maxSteps: longTaskLimit.optional(), maxTurns: longTaskLimit.optional() }).passthrough();

/** 按字段应用默认值；保留其他业务限制，不允许空值替代省略。 */
export function runLimits(raw: unknown, defaults: Partial<RunLimits> = {}): RunLimits {
  const parsed = fields.safeParse(raw === undefined ? {} : raw);
  if (!parsed.success) throw new Error('INVALID_LIMITS');
  return { ...parsed.data, maxSteps: parsed.data.maxSteps ?? defaults.maxSteps ?? defaultLimit,
    maxTurns: parsed.data.maxTurns ?? defaults.maxTurns ?? defaultLimit };
}
