import { publicDecision, publicFact } from './long-task-events.js';
import { confirmedResult } from './long-task-recovery.js';
import type { ReviewIssue } from './long-task-operations.js';
import type { Json } from './long-task-types.js';

/** 与 Java LensFailureReview.Blocker 对齐：只认宿主回执 data.failBlocker 签发的类别。 */
type Blocker = 'AUTHORIZATION' | 'TASK_FAILED' | 'NO_SAFE_ACTION';
type Source = 'RESULT' | 'REJECTED';
type Fact = { source: Source; operationId: string; blocker: Blocker } |
  { source: 'NO_READ_TOOL'; blocker: 'NO_SAFE_ACTION' };

const blockers: readonly string[] = ['AUTHORIZATION', 'TASK_FAILED', 'NO_SAFE_ACTION'];
/** 与 CanvasAgentToolType 的两个工具值对齐，用于核对宿主签发的 RESULT 事实结构。 */
const taskGetTool = 'gycanvas_free_task_get';
const extractAssetsTool = 'gycanvas_free_extract_assets';

const instructionLimit = 2400;
const rule = '上次 FAIL 暂未采纳。限原授权和费用，不绕过审核，不重派已受理、未确认或不可重试操作，不为复核重复付费。' +
  '复核批须给公开 progress.purpose。再次 FAIL 据新事实改写 reason，附 failReview：' +
  '从同一候选复制 source、blocker、operationId（若有），不用历史号、任务号或重放回执；' +
  'gap 写镜头或节点缺口及影响，evidence 写核实状态与未执行原因，requiredFix 写修复条件与验证办法。' +
  '三项及 reason 均须非空互异、不同于首次 reason，各限 200 个 UTF-16 代码单元的公开单行短句，不含原始输入、工具名、链接、凭据或私密推理。';

/** 子因仅用于本地诊断和模型纠偏，公开审计仍沿用四类 ReviewIssue。 */
const rejections = {
  MISSING_REVIEW: ['MISSING_FIELDS', '缺少 failReview 对象，须按下述字段补齐。'],
  UNSAFE_REASON: ['UNSAFE_CONTENT', 'reason 不符合公开摘要要求，请改为不超过 200 个 UTF-16 代码单元的脱敏单行短句。'],
  REPEATED_REASON: ['INVALID_EVIDENCE', 'reason 与首次 FAIL 相同，请根据最新核实结果说明具体阻碍。'],
  INVALID_CLASSIFICATION: ['MISSING_FIELDS', 'source 或 blocker 缺失或无效，须从同一候选原样复制。'],
  MISSING_SUMMARY: ['MISSING_FIELDS', 'gap、evidence、requiredFix 必须分别提供字符串。'],
  UNSAFE_SUMMARY: ['UNSAFE_CONTENT', 'gap、evidence 或 requiredFix 不符合公开摘要要求，改用非空脱敏单行短句，去除链接、参数和私密信息。'],
  REPEATED_SUMMARY: ['INVALID_EVIDENCE', '三项摘要不能互相重复，也不可与首次或本次 reason 相同，请分别描述缺口、证据与修复条件。'],
  INVALID_NO_READ_TOOL: ['INVALID_EVIDENCE', '仅候选明确列出 NO_READ_TOOL 时才可使用，须配 NO_SAFE_ACTION 且省略 operationId。'],
  INVALID_OPERATION_ID: ['MISSING_FIELDS', 'operationId 缺失或格式不符，须原样复制候选中的 64 位小写十六进制操作号。'],
  EMPTY_CANDIDATES: ['NO_CONFIRMED_FACT', '当前无可用候选，不能据此 FAIL，不得虚构引用。'],
  REFERENCE_MISMATCH: ['NO_CONFIRMED_FACT', '引用与候选不匹配，请从同一条相关候选原样复制 source、blocker 和对应的 operationId，不得拼接。'],
} as const satisfies Record<string, readonly [ReviewIssue, string]>;

function object(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function blockerOf(value: unknown): Blocker | undefined {
  return typeof value === 'string' && blockers.includes(value) ? value as Blocker : undefined;
}

/** 只采信宿主签发在 data.failBlocker 的失败分类，并核对回执结构与 source 一致。 */
function factOf(content: string, data: Json, tool: string, readOnly: boolean, rechecked: boolean): Fact | undefined {
  if (data.replayed === true) return undefined;
  const { operationId, kind: source, tasks } = data;
  const blocker = blockerOf(data.failBlocker);
  if (typeof operationId !== 'string' || !blocker || !Array.isArray(tasks)) return undefined;
  let detail: unknown;
  try { detail = JSON.parse(content); } catch { return undefined; }
  if (!object(detail)) return undefined;
  if (source === 'REJECTED') {
    if (tasks.length) return undefined;
    const code = detail.code;
    // 与 Java fact 对齐：拒绝须有合法业务码，参数错误与待处理不能证明失败。
    if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]+$/u.test(code) || code === 'INVALID_ARGUMENTS' ||
        detail.pending === true || detail.accepted === true || detail.taskId !== undefined) return undefined;
    if (code === 'TOOL_ACCESS_DENIED') {
      return blocker === 'AUTHORIZATION' && (detail.httpStatus === 401 || detail.httpStatus === 403)
        ? { source: 'REJECTED', operationId, blocker } : undefined;
    }
    return blocker === 'NO_SAFE_ACTION' ? { source: 'REJECTED', operationId, blocker } : undefined;
  }
  if (source !== 'RESULT') return undefined;
  if (!tasks.length) {
    // 只有资产提取同步失败能签发无任务的 RESULT；其余同步结果不能证明任务失败。
    return tool === extractAssetsTool && blocker === 'TASK_FAILED' && detail.extractionFailed === true &&
      detail.errorCode === 'ASSET_EXTRACTION_FAILED' ? { source: 'RESULT', operationId, blocker } : undefined;
  }
  if (tool !== taskGetTool || !readOnly || !rechecked || tasks.length !== 1) return undefined;
  const task = tasks[0];
  if (!object(task) || task.taskId !== detail.taskId || task.status !== detail.status) return undefined;
  if (task.status === 'UNKNOWN' && detail.errorCode === 'TASK_QUERY_FAILED') {
    return blocker === 'NO_SAFE_ACTION' ? { source: 'RESULT', operationId, blocker } : undefined;
  }
  return (task.status === 'FAILED' || task.status === 'CANCELLED') && detail.pending === false &&
    blocker === 'TASK_FAILED' ? { source: 'RESULT', operationId, blocker } : undefined;
}

/** 每轮只保留最新批次、由宿主签发且未被其他未决操作污染的候选。 */
export class FailureReview {
  private facts: Fact[];
  private invalid = false;
  private rechecked = false;
  private seen = new Set<string>();
  private rejection?: keyof typeof rejections;

  /** 首次退回尚未进行证据校验，不向公开 trace 新增枚举。 */
  get issue(): ReviewIssue | undefined { return this.rejection && rejections[this.rejection][0]; }

  /** 严格限定诊断字段，避免把模型正文、候选明细和操作号写入日志。 */
  get diagnostic() {
    return { issue: this.issue ?? 'FIRST_FAIL', detail: this.rejection ?? 'FIRST_FAIL', candidateCount: this.facts.length };
  }

  constructor(hasReadTool: boolean) {
    this.facts = hasReadTool ? [] : [{ source: 'NO_READ_TOOL', blocker: 'NO_SAFE_ACTION' }];
  }

  /** 每批开始重置候选；rechecked 表示本批是上次 FAIL 后带 purpose 的复核批。 */
  begin(rechecked: boolean) {
    this.facts = [];
    this.invalid = false;
    this.rechecked = rechecked;
    this.seen = new Set();
    this.rejection = undefined;
  }

  /** 未派发、重放、已受理、在途或未知回执都不能计入本轮候选。 */
  invalidate() {
    this.invalid = true;
    this.facts = [];
  }

  /** 只记录本批真实执行回执；宿主未签发 failBlocker 的不能作为依据。 */
  record(content: string, data: Json, tool: string, readOnly: boolean) {
    if (this.invalid) return;
    const operationId = data.operationId;
    if (typeof operationId === 'string' && this.seen.has(operationId)) {
      this.invalidate();
      return;
    }
    if (typeof operationId === 'string') this.seen.add(operationId);
    const fact = factOf(content, data, tool, readOnly, this.rechecked);
    if (fact) this.facts.push(fact);
    else if (data.replayed === true || !confirmedResult(content, data)) this.invalidate();
  }

  /** 只在仍有授权时提示只读取证；按完整候选计入预算，展示省略不改变校验集合。 */
  instruction(canRead = false, toolsAvailable = true) {
    const { issue, detail } = this.diagnostic;
    const reason = this.rejection ? rejections[this.rejection][1] : '首次 FAIL 必须退回复核，不发布，即使已附 failReview。';
    const missing = !this.facts.length ? (canRead && toolsAvailable
      ? '候选为空。如需核查任务，请在原授权内单独发起带公开 progress.purpose 的只读查询，以最新真实回执为准，不得重提原操作。'
      : '候选为空，禁止虚构失败证据或重提原操作，请依据已有事实重新决策。') : '';
    const prefix = `复核退回（${issue}${this.rejection ? '/' + detail : ''}）：${reason}${missing}` + rule +
      (toolsAvailable ? '' : '本次仅复核已有事实，禁止调用工具。');
    const label = (omitted: number) => omitted ? `宿主候选（省略末尾 ${omitted} 条）：` : '宿主候选（无省略）：';
    let entries = '';
    let omitted = this.facts.length;
    for (const fact of this.facts) {
      const entry = (entries ? ',' : '') + JSON.stringify(fact);
      // 预留数组方括号和省略说明，绝不截断操作号或 JSON。
      if (prefix.length + label(omitted - 1).length + entries.length + entry.length + '[]'.length > instructionLimit) break;
      entries += entry;
      omitted--;
    }
    return `${prefix}${label(omitted)}[${entries}]`;
  }

  private fail(rejection: keyof typeof rejections): undefined {
    this.rejection = rejection;
    return undefined;
  }

  /** 模型只能引用真实候选并补充公开事实，不接受自带的证明、凭据或扩展字段。 */
  decision(raw: Json, first: string, secrets: string[]): Json | undefined {
    this.rejection = undefined;
    const { failReview, reason, processedEventIds } = raw;
    if (!object(failReview)) return this.fail('MISSING_REVIEW');
    if (!publicFact(reason, secrets)) return this.fail('UNSAFE_REASON');
    if (reason === first) return this.fail('REPEATED_REASON');
    const { blocker, source, gap, evidence, requiredFix, operationId } = failReview;
    if (!blockerOf(blocker) || (source !== 'RESULT' && source !== 'REJECTED' && source !== 'NO_READ_TOOL')) {
      return this.fail('INVALID_CLASSIFICATION');
    }
    if (typeof gap !== 'string' || typeof evidence !== 'string' || typeof requiredFix !== 'string') {
      return this.fail('MISSING_SUMMARY');
    }
    if (!publicFact(gap, secrets) || !publicFact(evidence, secrets) || !publicFact(requiredFix, secrets)) {
      return this.fail('UNSAFE_SUMMARY');
    }
    if (new Set([gap, evidence, requiredFix]).size !== 3 ||
        new Set([gap, evidence, requiredFix, reason, first]).size !== 5) return this.fail('REPEATED_SUMMARY');
    let fact: Fact | undefined;
    if (source === 'NO_READ_TOOL') {
      if (blocker !== 'NO_SAFE_ACTION' || operationId !== undefined) return this.fail('INVALID_NO_READ_TOOL');
      fact = this.facts.find(item => item.source === 'NO_READ_TOOL');
    } else {
      if (typeof operationId !== 'string' || !/^[a-f0-9]{64}$/u.test(operationId)) return this.fail('INVALID_OPERATION_ID');
      fact = this.facts.find(item => item.source === source && item.blocker === blocker && item.operationId === operationId);
    }
    if (!fact) return this.fail(this.facts.length ? 'REFERENCE_MISMATCH' : 'EMPTY_CANDIDATES');
    const visible = JSON.parse(publicDecision(raw)(secrets)) as Json;
    // Java LensFailureReview.parse 只允许 FAIL 事件上的 action/reason/failReview/progress 四键。
    const event: Json = { action: 'FAIL', reason: visible.reason };
    if (visible.progress !== undefined) event.progress = visible.progress;
    event.failReview = { ...fact, gap, evidence, requiredFix };
    return { ...event, ...(processedEventIds === undefined ? {} : { processedEventIds }) };
  }
}
