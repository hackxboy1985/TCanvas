import { isDeepStrictEqual } from 'node:util';
import { failureContext, type ReviewContext, type ContextSource } from './long-task-review-context.js';
import { publicDecision, publicFact, publicWorkflow, rejectedRule, reviewRules, type ReviewField, type ReviewRule } from './long-task-events.js';
import { confirmedResult, retryableGuidance, retryableReceipt } from './long-task-recovery.js';
import type { ReviewIssue } from './long-task-operations.js';
import type { Json } from './long-task-types.js';

/** 与 Java LensFailureReview.Blocker 对齐：只认宿主回执 data.failBlocker 签发的类别。 */
type Blocker = 'AUTHORIZATION' | 'TASK_FAILED' | 'NO_SAFE_ACTION';
type Source = 'RESULT' | 'REJECTED';
type Fact = { source: Source; operationId: string; blocker: Blocker; context?: ReviewContext } |
  { source: 'NO_READ_TOOL'; blocker: 'NO_SAFE_ACTION' };

const blockers: readonly string[] = ['AUTHORIZATION', 'TASK_FAILED', 'NO_SAFE_ACTION'];
/** 仅旧协议需要按工具核对事实结构；新协议直接核验宿主签发的操作定位。 */
const taskGetTool = 'gycanvas_free_task_get';
const extractAssetsTool = 'gycanvas_free_extract_assets';

const instructionLimit = 2400;
const rule = '上次 FAIL 暂未采纳。限原授权和费用，不绕过审核，不重派已受理、未确认或不可重试操作，不为复核重复付费。' +
  '复核批须给公开 progress.purpose。再次 FAIL 据新事实改写 reason，附 failReview：' +
  '从同一候选复制 source、blocker、operationId（若有），不用历史号、任务号或重放回执；' +
  'gap 写具体对象、环节、影响，evidence 写核实状态与未执行原因，requiredFix 写修复条件与验证办法。' +
  '三项及 reason 均须非空互异、不同于首次 reason，各限 200 个 UTF-16 代码单元的公开单行短句，不含原始输入、工具名、链接、凭据或私密推理。';

/** 每个拒绝子因只对应一个审计类别；宿主支持时只附加子因键，纠偏文案不出站。 */
const rejections = {
  MISSING_REASON: ['MISSING_FIELDS', '缺少 reason，须写明具体失败原因、所处步骤和影响，不能只报失败。'],
  MISSING_CONTEXT: ['MISSING_FIELDS', '缺少 failReview.context，请逐字段复制同一条真实失败候选的 context。'],
  MISSING_WORKFLOW: ['MISSING_FIELDS', '缺少有效的 failReview.workflow。依据同轮计划，用 1 至 200 个 UTF-16 代码单元的公开单行短句说明实际受阻环节，不能填工具键。'],
  CONTEXT_MISMATCH: ['INVALID_EVIDENCE', 'context 与本批失败候选不符，不能增删、改写或拼接字段。'],
  NO_FAILURE_RECEIPT: ['NO_CONFIRMED_FACT', '当前没有可证明失败的真实回执，不能凭文字、无只读工具或最近定位宣告失败。'],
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

export type ReviewDetail = keyof typeof rejections;

const materialReference = '素材链接（见原回执）';

/** 只替换 HTTPS 引用，查询串及片段整体移除。没有文字说明或带登录凭据的链接仍不通过。 */
function materialText(value: unknown): unknown {
  if (typeof value !== 'string' || !/https:\/\//iu.test(value)) return value;
  // 先完整吞掉中文路径、查询和片段，再恢复末尾连续中文说明；绝不在路径中间停下。
  const text = value.replace(/https:\/\/[^\s<>"“”‘’。，；！？、（）【】]+/giu, raw => {
    const suffix = raw.match(/\p{Script=Han}+$/u)?.[0] ?? '';
    try {
      const url = new URL(raw.slice(0, raw.length - suffix.length));
      return (url.username || url.password ? '密码' : materialReference) + suffix;
    } catch { return 'https://'; }
  });
  return /[\p{L}\p{N}]/u.test(text.replaceAll(materialReference, '')) ? text : 'https://';
}

/** 首次和后续决策在去重前共用相同的引用形式，结构化上下文绝不替换。 */
export function normalizeReview(raw: Json): Json {
  const result = { ...raw, reason: materialText(raw.reason) };
  if (!object(raw.failReview)) return result;
  const { gap, evidence, requiredFix } = raw.failReview;
  return { ...result, failReview: { ...raw.failReview, gap: materialText(gap), evidence: materialText(evidence),
    requiredFix: materialText(requiredFix), workflow: materialText(raw.failReview.workflow) } };
}

/** 只有格式类拒绝才能带字段与规则，且两者必须成对出现。 */
export function validReviewFormat(detail: unknown, field: unknown, rule: unknown): boolean {
  if (typeof rule !== 'string' || !Object.hasOwn(reviewRules, rule)) return false;
  return detail === 'UNSAFE_REASON' ? field === 'reason' : detail === 'UNSAFE_SUMMARY' &&
    (field === 'gap' || field === 'evidence' || field === 'requiredFix');
}

/** 旧存储内容必须重新校验，不能将任意字符串作为审计类别。 */
export function validIssue(issue: unknown): issue is ReviewIssue {
  return Object.values(rejections).some(([category]) => category === issue);
}

/** 持久化的历史追踪可以缺少子因；未知值、继承键和不匹配的类别不得上报。 */
export function matchesReviewDetail(issue: unknown, detail: unknown): detail is ReviewDetail {
  return typeof detail === 'string' && Object.hasOwn(rejections, detail) && rejections[detail as ReviewDetail][0] === issue;
}

function object(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function blockerOf(value: unknown): Blocker | undefined {
  return typeof value === 'string' && blockers.includes(value) ? value as Blocker : undefined;
}

/** 新协议以宿主签发为准，不依赖具体工具名、业务流程或工具正文的私有结构。 */
function signedFact(data: Json, context: ReviewContext): Fact | undefined {
  const { kind: source, operationId, tasks } = data;
  const blocker = blockerOf(data.failBlocker);
  if (!blocker || typeof operationId !== 'string' || !/^[a-f0-9]{64}$/u.test(operationId) ||
      !Array.isArray(tasks) || data.replayed === true || data.pending === true || !failureContext(context)) return;
  if (source === 'REJECTED') {
    if (context.status !== 'REJECTED' || tasks.length || data.accepted === true) return;
  } else if (source === 'RESULT') {
    if (context.status === 'REJECTED') return;
    // 有任务时仍须是同一真实任务的终态，不能掩盖同批尚未决的任务。
    if (tasks.some(task => !object(task) || !['SUCCESS', 'FAILED', 'CANCELLED'].includes(String(task.status))) ||
        (tasks.length && !tasks.some(task => task.taskId === context.taskId && task.status === context.status))) return;
  } else return;
  return { source, operationId, blocker, context };
}

/** 旧协议按原有工具和回执结构校验，不能凭模型自报采信失败。 */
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
  private retryable = false;
  private rechecked = false;
  private seen = new Set<string>();
  private rejection?: ReviewDetail;
  private formatIssue?: { reviewField: ReviewField; reviewRule: ReviewRule };

  /** 仅新协议对外附加结构化格式原因。 */
  get format() { return this.formatIssue; }
  private lastReceipt?: ReviewContext;
  private matched?: ReviewContext;
  /** 本轮目录授权的全部工具名；workflow 只填其中任一纯工具名均不能算业务环节。 */
  private readonly authorizedTools: ReadonlySet<string>;

  /** 最近回执只用于定位，不能替代同一候选的完整匹配。 */
  get location(): { reviewContext?: ReviewContext; reviewContextSource?: ContextSource } {
    if (this.matched) return { reviewContext: this.matched, reviewContextSource: 'MATCHED' };
    return this.lastReceipt ? { reviewContext: this.lastReceipt, reviewContextSource: 'LAST_RECEIPT' } : {};
  }

  /** 首次退回不是证据校验子因，不能把日志占位符作为审计数据发送。 */
  get detail(): ReviewDetail | undefined { return this.rejection; }

  /** 首次退回尚未进行证据校验，不向公开 trace 新增枚举。 */
  get issue(): ReviewIssue | undefined { return this.rejection && rejections[this.rejection][0]; }

  /** 严格限定诊断字段，避免把模型正文、候选明细和操作号写入日志。 */
  get diagnostic() {
    return { issue: this.issue ?? 'FIRST_FAIL', detail: this.rejection ?? 'FIRST_FAIL', candidateCount: this.facts.length, ...this.location, ...this.formatIssue };
  }

  constructor(hasReadTool: boolean, readonly contextRequired = false, authorizedTools: readonly string[] = []) {
    this.authorizedTools = new Set(authorizedTools);
    this.facts = hasReadTool || contextRequired ? [] : [{ source: 'NO_READ_TOOL', blocker: 'NO_SAFE_ACTION' }];
  }

  /** 每批开始重置候选；rechecked 表示本批是上次 FAIL 后带 purpose 的复核批。 */
  begin(rechecked: boolean) {
    this.facts = [];
    this.invalid = false;
    this.retryable = false;
    this.rechecked = rechecked;
    this.matched = undefined;
    this.formatIssue = undefined;
    this.seen = new Set();
    this.rejection = undefined;
  }

  /** 未派发、重放、已受理、在途或未知回执都不能计入本轮候选。 */
  invalidate() {
    this.matched = undefined;
    this.invalid = true;
    this.facts = [];
  }

  /** 只记录本批真实执行回执；宿主未签发 failBlocker 的不能作为依据。 */
  record(content: string, data: Json, tool: string, readOnly: boolean, context?: ReviewContext,
         retryable = retryableReceipt(content, data)) {
    if (this.contextRequired && context && data.replayed !== true) this.lastReceipt = context;
    // 同批存在可重试或未确认操作时，其余失败也不能用来终止整单。
    this.retryable ||= retryable;
    if (this.retryable || data.unconfirmed === true || (this.contextRequired && !context)) return this.invalidate();
    if (this.invalid) return;
    const operationId = data.operationId;
    if (typeof operationId === 'string' && this.seen.has(operationId)) {
      this.invalidate();
      return;
    }
    if (typeof operationId === 'string') this.seen.add(operationId);
    if (this.contextRequired && context) {
      const fact = signedFact(data, context);
      if (fact) this.facts.push(fact);
      else if (data.failBlocker !== undefined || data.replayed === true || context.status !== 'SUCCESS' ||
          !confirmedResult(content, data)) this.invalidate();
      return;
    }
    const fact = factOf(content, data, tool, readOnly, this.rechecked);
    if (fact) this.facts.push(fact);
    else if (data.replayed === true || !confirmedResult(content, data)) this.invalidate();
  }

  /** 只在仍有授权时提示只读取证；按完整候选计入预算，展示省略不改变校验集合。 */
  instruction(canRead = false, toolsAvailable = true) {
    const { issue, detail } = this.diagnostic;
    const reason = this.formatIssue
      ? `${this.formatIssue.reviewField}（${this.formatIssue.reviewRule}）：${reviewRules[this.formatIssue.reviewRule]}。`
      : this.rejection ? rejections[this.rejection][1] : '首次 FAIL 必须退回复核，不发布，即使已附 failReview。';
    const missing = this.retryable ? retryableGuidance : !this.facts.length ? (canRead && toolsAvailable
      ? '候选为空。如需核查任务，请在原授权内单独发起带公开 progress.purpose 的只读查询，以最新真实回执为准，不得重提原操作。'
      : '候选为空，禁止虚构失败证据或重提原操作，请依据已有事实重新决策。') : '';
    const requirement = this.contextRequired ? '必须原样复制同一失败候选的完整 context；无失败候选不得 FAIL，不得使用 NO_READ_TOOL。' +
      '另在 failReview.workflow 用公开单行短句自由描述本轮任务计划中的实际受阻环节，不要编造流程、填写工具键或写入 context。' +
      (!this.facts.length && this.lastReceipt ? '最近实际回执（仅供定位，不能证明失败）：' + JSON.stringify(this.lastReceipt) : '') : '';
    const prefix = `复核退回（${issue}${this.rejection ? '/' + detail : ''}）：${reason}${missing}` + rule + requirement +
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

  /** 先走原有公开校验，再按实际不合格字段给出有限的纠偏原因。 */
  private unsafe(reviewField: ReviewField, value: unknown, secrets: string[]): undefined {
    if (this.contextRequired) this.formatIssue = { reviewField, reviewRule: rejectedRule(value, secrets) };
    return this.fail(reviewField === 'reason' ? 'UNSAFE_REASON' : 'UNSAFE_SUMMARY');
  }

  private fail(rejection: ReviewDetail): undefined {
    this.rejection = rejection;
    return undefined;
  }

  /** 模型只能引用真实候选并补充公开事实，不接受自带的证明、凭据或扩展字段。 */
  decision(raw: Json, first: string | undefined, secrets: string[]): Json | undefined {
    this.rejection = undefined;
    this.formatIssue = undefined;
    const { failReview, reason, processedEventIds } = raw;
    this.matched = undefined;
    if (this.contextRequired) {
      if (object(failReview)) {
        const candidate = this.facts.find(item => item.source !== 'NO_READ_TOOL' && item.source === failReview.source &&
          item.blocker === failReview.blocker && item.operationId === failReview.operationId);
        if (candidate && candidate.source !== 'NO_READ_TOOL' && isDeepStrictEqual(candidate.context, failReview.context)) {
          this.matched = candidate.context;
        }
      }
      if (typeof reason !== 'string' || !reason.trim()) return this.fail('MISSING_REASON');
    }
    if (first === undefined) return;
    if (this.contextRequired && (!this.facts.length || (object(failReview) && failReview.source === 'NO_READ_TOOL'))) {
      return this.fail('NO_FAILURE_RECEIPT');
    }
    if (!object(failReview)) return this.fail('MISSING_REVIEW');
    if (!publicFact(reason, secrets)) return this.unsafe('reason', reason, secrets);
    if (reason === first) return this.fail('REPEATED_REASON');
    const { blocker, source, gap, evidence, requiredFix, operationId } = failReview;
    if (!blockerOf(blocker) || (source !== 'RESULT' && source !== 'REJECTED' && source !== 'NO_READ_TOOL')) {
      return this.fail('INVALID_CLASSIFICATION');
    }
    if (typeof gap !== 'string' || typeof evidence !== 'string' || typeof requiredFix !== 'string') {
      return this.fail('MISSING_SUMMARY');
    }
    if (!publicFact(gap, secrets)) return this.unsafe('gap', gap, secrets);
    if (!publicFact(evidence, secrets)) return this.unsafe('evidence', evidence, secrets);
    if (!publicFact(requiredFix, secrets)) return this.unsafe('requiredFix', requiredFix, secrets);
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
    if (this.contextRequired) {
      if (!object(failReview.context)) return this.fail('MISSING_CONTEXT');
      if (!this.matched) return this.fail('CONTEXT_MISMATCH');
      // 业务环节由模型根据同轮计划说明，不能用它推断或替换任何操作证据；只填任一授权工具名也不算说明。
      if (!publicWorkflow(failReview.workflow, secrets) || failReview.workflow === this.matched.tool ||
          this.authorizedTools.has(failReview.workflow)) return this.fail('MISSING_WORKFLOW');
    }
    const visible = JSON.parse(publicDecision(raw)(secrets)) as Json;
    // Java LensFailureReview.parse 只允许 FAIL 事件上的 action/reason/failReview/progress 四键。
    const event: Json = { action: 'FAIL', reason: visible.reason };
    if (visible.progress !== undefined) event.progress = visible.progress;
    event.failReview = { ...fact, gap, evidence, requiredFix, ...(this.contextRequired ? { workflow: failReview.workflow } : {}) };
    return { ...event, ...(processedEventIds === undefined ? {} : { processedEventIds }) };
  }
}
