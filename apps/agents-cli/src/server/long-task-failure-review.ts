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

const rule = '上次 FAIL 暂未采纳。首次 FAIL 只退回复审，不发布。限原授权，不扩大费用或绕过审核，已受理、未确认或不可重试的操作不得重派。' +
  '按真实回执修复或复核；复核工具批须给公开 progress.purpose，禁止为了复核重复付费。' +
  '重新 FAIL 须换用最新事实说明 reason，并给 failReview：{blocker, source, operationId?, gap, evidence, requiredFix}；' +
  'source、operationId、blocker 必须原样取自本轮最新相关宿主回执的 data.kind、data.operationId、data.failBlocker，不得借用历史号、任务号或重放回执。' +
  'gap 写哪个镜头或原节点缺什么、影响什么；evidence 写已核实的状态、实际核查与未执行原因；requiredFix 写修复条件与验证办法；' +
  'gap、evidence、requiredFix 为三项非空、互异、不复述 reason 的公开短句，各不超过 200 个 UTF-16 代码单元；不含原始输入、工具名、链接、凭据或私密推理。' +
  '仅下列宿主签发的候选可用：';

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
  /** 最近一次复审 FAIL 被拒的原因，供执行器写入公开 trace。 */
  issue: ReviewIssue | undefined = undefined;

  constructor(hasReadTool: boolean) {
    this.facts = hasReadTool ? [] : [{ source: 'NO_READ_TOOL', blocker: 'NO_SAFE_ACTION' }];
  }

  /** 每批开始重置候选；rechecked 表示本批是上次 FAIL 后带 purpose 的复核批。 */
  begin(rechecked: boolean) {
    this.facts = [];
    this.invalid = false;
    this.rechecked = rechecked;
    this.seen = new Set();
    this.issue = undefined;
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

  instruction() { return (rule + JSON.stringify(this.facts)).slice(0, 2400); }

  private fail(issue: ReviewIssue): undefined {
    this.issue = issue;
    return undefined;
  }

  /** 模型只能引用真实候选并补充公开事实，不接受自带的证明、凭据或扩展字段。 */
  decision(raw: Json, first: string, secrets: string[]): Json | undefined {
    this.issue = undefined;
    const { failReview, reason, processedEventIds } = raw;
    if (!object(failReview)) return this.fail('MISSING_FIELDS');
    if (!publicFact(reason, secrets)) return this.fail('UNSAFE_CONTENT');
    if (reason === first) return this.fail('INVALID_EVIDENCE');
    const { blocker, source, gap, evidence, requiredFix, operationId } = failReview;
    if (!blockerOf(blocker) || (source !== 'RESULT' && source !== 'REJECTED' && source !== 'NO_READ_TOOL')) {
      return this.fail('MISSING_FIELDS');
    }
    if (typeof gap !== 'string' || typeof evidence !== 'string' || typeof requiredFix !== 'string') {
      return this.fail('MISSING_FIELDS');
    }
    if (!publicFact(gap, secrets) || !publicFact(evidence, secrets) || !publicFact(requiredFix, secrets)) {
      return this.fail('UNSAFE_CONTENT');
    }
    if (new Set([gap, evidence, requiredFix]).size !== 3 ||
        new Set([gap, evidence, requiredFix, reason, first]).size !== 5) return this.fail('INVALID_EVIDENCE');
    let fact: Fact | undefined;
    if (source === 'NO_READ_TOOL') {
      if (blocker !== 'NO_SAFE_ACTION' || operationId !== undefined) return this.fail('INVALID_EVIDENCE');
      fact = this.facts.find(item => item.source === 'NO_READ_TOOL');
    } else {
      if (typeof operationId !== 'string' || !/^[a-f0-9]{64}$/u.test(operationId)) return this.fail('MISSING_FIELDS');
      fact = this.facts.find(item => item.source === source && item.blocker === blocker && item.operationId === operationId);
    }
    if (!fact) return this.fail('NO_CONFIRMED_FACT');
    const visible = JSON.parse(publicDecision(raw)(secrets)) as Json;
    // Java LensFailureReview.parse 只允许 FAIL 事件上的 action/reason/failReview/progress 四键。
    const event: Json = { action: 'FAIL', reason: visible.reason };
    if (visible.progress !== undefined) event.progress = visible.progress;
    event.failReview = { ...fact, gap, evidence, requiredFix };
    return { ...event, ...(processedEventIds === undefined ? {} : { processedEventIds }) };
  }
}
