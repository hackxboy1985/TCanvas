import { createHash, randomUUID } from "node:crypto";
import { setActivityPhase, type LongTaskActivity } from "./long-task-activity.js";
import { TERMINAL_TASK_STATES } from './long-task-protocol.js';
import type { HostPort, Json, Row, RunCommands, RunStore, Scope, Status, TurnResult, WaitReason } from "./long-task-types.js";
import { prepareWait, validateWake, waitDraftError } from "./long-task-wait.js";
import { runLimits, type RunLimits } from "./long-task-limits.js";
import { USER_CANCEL, cancelMessage, CommittedDelivery, failureCode, outcome, outcomeReason, stopMessage, stopTrace, type Outcome } from "./long-task-stop.js";
import { inspectOperations, type Trace, type Tracking, type Operation } from "./long-task-operations.js";
import { confirmationIssue, confirmationLog } from "./long-task-confirmation.js";

type Config = { owner: string; leaseMs: number; retryMs: number; batch: number; maxTurns?: number; maxSteps?: number };
type Fact = { taskId: string; factId: string; eventId: string; fact: Json };
type State = Json & { start: Json; sessionId: string; tasks: string[]; facts: Fact[]; processed: string[]; errMsg?: string;
  receipts: {id: string; digest: string}[]; progress?: Json; safeProgress?: Json; wait?: Json; pending?: string[];
  trace?: Trace; checking?: Tracking; checkedOperations?: Json[]; stopRetries?: number;
  evidence?: Json; deliveryId?: string; errorCode?: string; result?: Json };
const final = new Set<Status>(TERMINAL_TASK_STATES);
const obj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.trim() === v;
const digest = (body: Json) => createHash("sha256").update(JSON.stringify(body, (_, v: unknown) =>
  obj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest("hex");
/** 递归排序的对象规范化：用于比较旧 start 的公开输入边界，避免因字段顺序误判。 */
const canonical = (value: unknown): string => JSON.stringify(value ?? null, (_, v: unknown) =>
  obj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const state = (row: Row) => row.data as State;

/** 已采纳的失败按宿主签发的 blocker 记录专用停止码；其它失败仍为 AGENT_FAILED。 */
function failedStopCode(decision: Json): string {
  const review = decision.failReview;
  return obj(review) && review.blocker === "CREDIT_INSUFFICIENT" ? "CREDIT_INSUFFICIENT" : "AGENT_FAILED";
}

/** 只根据当前状态和已校验的订阅模式投影，避免停止后仍显示旧等待。 */
function waitReason(row: Row): WaitReason | undefined {
  if (row.status === "WAITING_TIMER") return "TIMER";
  if (row.status === "CHECKING") return "OPERATION_CHECK";
  if (row.status !== "REGISTERING" && row.status !== "WAITING") return;
  const mode = state(row).wait?.mode;
  if (mode === "ALL") return "TASK_ALL";
  if (mode === "ANY") return "TASK_ANY";
}

/** 只从脱敏投影接续结构化计划；未上报的字段沿用上轮，显式空数组清空清单。 */
function recoveryProgress(previous?: Json, current?: Json): Json | undefined {
  const progress: Json = {};
  for (const source of [previous, current]) {
    if (!source) continue;
    for (const key of ["plan", "todo"]) {
      const list = source[key];
      if (Array.isArray(list) && list.every(nonempty)) progress[key] = [...list];
    }
    if (nonempty(source.status)) progress.status = source.status;
  }
  return Object.keys(progress).length ? progress : undefined;
}

/** 交付回读只接受原交付号、明确已验收及非空结构化真实结果。 */
function committedResult(error: unknown, expected: unknown): Json | undefined {
  if (!(error instanceof CommittedDelivery) || !nonempty(expected) || error.deliveryId !== expected) return;
  const receipt = error.receipt;
  if (!obj(receipt) || receipt.accepted !== true || !obj(receipt.result) || !Object.keys(receipt.result).length ||
      (receipt.deliveryId !== undefined && receipt.deliveryId !== expected)) return;
  return receipt.result;
}

/** 整单控制器只保存服务端配置；每次状态迁移基于共享快照。 */
export class LongTaskRuntime implements RunCommands {
  private readonly defaults: RunLimits;
  private readonly active = new Map<string, Promise<boolean>>();
  private scanning = false;

  constructor(private store: RunStore, private host: HostPort, private config: Config, private activity?: LongTaskActivity) {
    this.defaults = runLimits({ maxSteps: config.maxSteps, maxTurns: config.maxTurns });
    if (!nonempty(config.owner) || !/^[A-Za-z0-9_-]+$/.test(config.owner) || [config.retryMs, config.batch, config.leaseMs]
      .some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error("INVALID_RUNTIME_CONFIG");
  }

  private async read(scope: Scope) {
    const row = await this.store.load(scope);
    if (!row) throw new Error("NOT_FOUND");
    return row;
  }

  private view(scope: Scope, row: Row): Json {
    const d = state(row);
    const errorCode = row.status === "STOPPING" && d.stopReason !== "CANCELLED" ? d.stopReason : d.errorCode;
    return { runId: scope.runId, sessionId: d.sessionId, status: row.status, revision: row.revision, claim: row.claim,
      attemptId: row.attemptId, trace: stopTrace(d.trace, errorCode), sealPending: d.sealPending, waitReason: waitReason(row),
      errorCode,
      result: row.status === "SUCCESS" ? d.result : undefined };
  }

  /** 只预检当前部署额度，既不读写运行记录，也不调用模型。 */
  async checkLimits(_scope: Scope, body: Json) {
    if (!Object.hasOwn(body, "limits") || Object.keys(body).length !== 1) throw new Error("INVALID_LIMITS");
    const limits = runLimits(body.limits, this.defaults);
    this.host.checkBudget?.(limits);
    return { accepted: true, limits };
  }

  async start(scope: Scope, body: Json) {
    if (![body.goal, body.scopeRef, body.requestId, body.deadlineAt].every(nonempty) ||
        body.runId !== undefined && body.runId !== scope.runId) throw new Error("INVALID_START");
    const deadline = Date.parse(String(body.deadlineAt));
    const previous = await this.store.load(scope);
    if (!previous) {
      const now = await this.store.now(scope);
      if (!Number.isSafeInteger(deadline) || deadline <= now) throw new Error("INVALID_DEADLINE");
      const recovery = await this.recoverySession(scope, body, deadline, now);
      const sessionId = recovery?.sessionId ?? scope.runId;
      const limits = recovery?.limits ?? runLimits(body.limits, this.defaults);
      this.host.checkBudget?.(limits);
      const data: State = { start: { ...body, limits }, sessionId, tasks: [], facts: [], processed: [], receipts: [] };
      if (recovery?.progress) data.progress = data.safeProgress = recovery.progress;
      await this.store.create(scope, { status: "READY", revision: 1, claim: recovery?.claim ?? 0, dueAt: now, deadline,
        owner: "", attemptId: "", leaseUntil: 0, data });
    }
    const row = previous ?? await this.store.load(scope);
    if (!row) throw new Error("INVALID_DEADLINE");
    if (row.data.tombstone === true) return this.view(scope,row);
    // 重投按原单快照比较，不受后续部署默认值变化影响；老单未存两个值时按协议各 60。
    const saved = state(row).start;
    const limits = runLimits(saved.limits);
    if (digest({ ...saved, limits }) !== digest({ ...body, limits: runLimits(body.limits, limits) })) {
      throw new Error("CONFLICT");
    }
    return this.view(scope, row);
  }

  /** 显式恢复只关联同 scope/goal/input 的旧 FAILED 执行；只读旧快照，不复制授权/已处理事件/输出。 */
  private async recoverySession(scope: Scope, body: Json, deadline: number, now: number)
      : Promise<{ sessionId: string; claim: number; limits: RunLimits; progress?: Json } | null> {
    if (body.recoveryOf === undefined || body.recoveryOf === null) return null;
    const oldRunId = body.recoveryOf;
    if (!nonempty(oldRunId) || oldRunId === scope.runId) throw new Error("INVALID_RECOVERY");
    const old = await this.store.load({ providerId: scope.providerId, tenantId: scope.tenantId, runId: oldRunId });
    if (!old || old.status !== "FAILED") throw new Error("INVALID_RECOVERY");
    const recoveredRunId = createHash("sha256").update(JSON.stringify(
      ["canvas-recovery", scope.providerId, scope.tenantId, oldRunId])).digest("hex").slice(0, 32);
    if (scope.runId !== recoveredRunId || body.requestId !== "recover-" + recoveredRunId)
      throw new Error("INVALID_RECOVERY");
    const oldStart = state(old).start;
    const limits = runLimits(oldStart.limits);
    if (oldStart.scopeRef !== body.scopeRef || oldStart.goal !== body.goal ||
        oldStart.entryRef !== body.entryRef || oldStart.toolSetRef !== body.toolSetRef ||
        canonical(oldStart.locale) !== canonical(body.locale) ||
        canonical(oldStart.inputRefs) !== canonical(body.inputRefs) ||
        canonical(limits) !== canonical(runLimits(body.limits, limits)) ||
        canonical(oldStart.expectedDelivery) !== canonical(body.expectedDelivery)) throw new Error("INVALID_RECOVERY");
    // 与 start 共用存储时钟：新截止已校验为未来，原单超时失败且无待确认封权时才允许续期。
    const canExtend = state(old).errorCode === "DEADLINE" && old.deadline <= now && old.data.sealPending !== true;
    if (!Number.isSafeInteger(old.deadline) || (deadline > old.deadline && !canExtend)) throw new Error("INVALID_RECOVERY");
    if (old.claim >= limits.maxTurns) throw new Error("TURN_LIMIT");
    return { sessionId: state(old).sessionId, claim: old.claim, limits, progress: recoveryProgress(state(old).safeProgress) };
  }

  async get(scope: Scope) { return this.view(scope, await this.read(scope)); }

  private async move(scope: Scope, row: Row, status: Status, dueAt: number, changes: Json = {}, notice?: Outcome) {
    const data = { ...row.data, ...changes };
    // 非失败迁移保留本轮原文（含空串）；框架失败在停止快照中另存本次诊断。
    if (row.status === "RUNNING" && status !== "RUNNING" && row.tracking?.errMsg !== undefined && typeof changes.errMsg !== "string") {
      data.errMsg = row.tracking.errMsg;
    }
    // 离开执行态时跟踪记录会被清除；中断、失租与核对也要在同一次 CAS 接续最近计划。
    const checkpoint = row.status === "RUNNING" && row.tracking?.safeProgress;
    if (checkpoint && !("safeProgress" in changes)) {
      data.safeProgress = recoveryProgress(state(row).safeProgress, checkpoint);
      data.progress = { ...state(row).progress, ...checkpoint };
    }
    const next = { ...row, revision: row.revision + 1, status, dueAt, data };
    return await this.store.save(scope, row, next, notice) ? next : null;
  }

  /** 只有真实匹配的等待能进入 READY，收到通知不在请求线程发模型。 */
  async wake(scope: Scope, body: Json): Promise<Json> {
    const row = await this.read(scope);
    const d = state(row);
    const id = body.notificationId;
    if (!nonempty(id) || scope.runId !== body.runId) throw new Error("INVALID_WAKE");
    const hash = digest(body);
    const seen = d.receipts.find(r => r.id === id);
    if (seen && seen.digest !== hash) throw new Error("CONFLICT");
    if (seen) return { notificationId: id, disposition: "DUPLICATE" };
    if (!d.wait || d.wait.waitId !== body.waitId || !["REGISTERING", "WAITING"].includes(row.status))
      return {notificationId:id, disposition:"STALE"};
    validateWake(d.wait, body);
    const facts = [...d.facts];
    for (const fact of body.facts as Json[]) {
      const old = facts.find(f => f.factId === fact.factId || f.taskId === fact.taskId);
      if (old && digest(old.fact) !== digest(fact)) throw new Error("CONFLICT");
      if (!old) facts.push({factId:String(fact.factId), taskId:String(fact.taskId), eventId:String(facts.length + 1), fact});
    }
    const now = await this.store.now(scope);
    if (now >= row.deadline) return {notificationId:id, disposition:"STALE"};
    const next = await this.move(scope,row,"READY",now,{facts, processed:d.pending ?? d.processed,
      pending:undefined, wait:undefined, receipts:[...d.receipts,{id,digest:hash}],
      wakeReason:body.reason, remainingTaskIds:body.remainingTaskIds, unknownTaskIds:body.unknownTaskIds});
    if (!next) throw new Error("UNAVAILABLE");
    return {notificationId:id, disposition:"ACCEPTED"};
  }

  async cancel(scope: Scope, body: Json) {
    const cancelReason = body?.reasonCode;
    if (cancelReason !== USER_CANCEL || !nonempty(body.commandId) || !Number.isSafeInteger(body.cancelEpoch) || Number(body.cancelEpoch) <= 0)
      throw new Error("INVALID_CANCEL");
    let current = await this.store.load(scope);
    const cancelDigest = digest(body);

    if (!current) {
      // 取消先到时保留墓碑，迟到的启动不能再次创建任务。
      const now = await this.store.now(scope);
      await this.store.create(scope, {status:"CANCELLED", revision:1, claim:0, deadline:now, dueAt:0,
        owner:"",attemptId:"",leaseUntil:0,data:{sessionId:scope.runId, cancelDigest,cancelReason,tombstone:true,errMsg:cancelMessage(cancelReason)}});
      current = await this.read(scope);
    }
    if (current.data.cancelDigest === cancelDigest) return this.view(scope,current);
    if (final.has(current.status) || current.status === "STOPPING") throw new Error("CONFLICT");
    await this.stop(scope,current,"CANCELLED",{cancelDigest,cancelReason});
    return this.get(scope);
  }

  /**
   * 受控 UNKNOWN 核对恢复：仅宿主已核实原执行关轮、无在途/未知操作、回执齐全、未过期且本轮未派发时，
   * 才可对异常轮原 claim/revision 原子转回 READY；旧核对不能重启后续异常轮，同一命令并发/重试幂等。
   */
  async reconcile(scope: Scope, body: Json) {
    const keys = Object.keys(body).sort();
    if (keys.length !== 3 || keys[0] !== "attemptId" || keys[1] !== "commandId" || keys[2] !== "expectedRevision")
      throw new Error("INVALID_RECONCILE");
    const commandId = body.commandId;
    const expectedRevision = body.expectedRevision;
    const attemptId = body.attemptId;
    if (!nonempty(commandId) || !Number.isSafeInteger(expectedRevision) || Number(expectedRevision) <= 0 ||
        !nonempty(attemptId)) throw new Error("INVALID_RECONCILE");
    for (let attempt = 0; attempt < 4; attempt++) {
      const row = await this.read(scope);
      const used = Array.isArray(row.data.reconciles) ? row.data.reconciles : [];
      const prior = used.find(item => obj(item) && item.commandId === commandId);
      if (prior) {
        if (prior.expectedRevision !== expectedRevision || prior.attemptId !== attemptId ||
            row.status === "UNKNOWN") throw new Error("CONFLICT");
        return this.view(scope, row);
      }
      if (row.status !== "UNKNOWN" || row.data.errorCode !== "TURN_OUTCOME_UNKNOWN" ||
          row.revision !== expectedRevision || row.attemptId !== attemptId) throw new Error("CONFLICT");
      const now = await this.store.now(scope);
      const limits = runLimits(state(row).start.limits);
      if (now >= row.deadline || row.claim >= limits.maxTurns) throw new Error("CONFLICT");
      this.host.checkBudget?.(limits);
      const next = await this.move(scope, row, "READY", now, { reconciles: [...used,
        { commandId, expectedRevision, attemptId }], errorCode: undefined });
      if (next) return this.view(scope, next);
    }
    throw new Error("UNAVAILABLE");
  }

  /** 先持久化停止意图，再撤销宿主授权，断网可由其它副本继续。 */
  private async stop(scope: Scope, row: Row, reason: string, changes: Json = {}) {
    setActivityPhase("STOPPING");
    const at = await this.store.now(scope);
    // 取消、截止或查账失败都可能抢占复核，写入停止快照前就要清除已失效的诊断。
    const trace: Trace = (changes.trace as Trace | undefined) ?? row.tracking?.trace ?? state(row).trace ??
      { phase: 'RUNTIME', module: 'runtime', method: 'advance', taskIds: [] };
    const errMsg = stopMessage(row, reason, trace, changes, at);
    const next = await this.move(scope,row,"STOPPING",at,{...changes,trace:stopTrace(trace,reason),stopReason:reason,stopAt:at,
      errorCode:undefined,errMsg});
    if (!next) throw new Error("UNAVAILABLE");
    await this.finishStop(scope,next);
  }

  private async finishStop(scope: Scope, row: Row) {
    setActivityPhase("STOPPING");
    const d = state(row);
    const now = await this.store.now(scope);
    const reason = String(d.stopReason);
    // 旧 STOPPING 尚无 stopAt，首次补发沿用原调度时刻，之后重试不得漂移。
    const at = typeof d.stopAt === "number" ? d.stopAt : row.dueAt;
    const cancelReason = reason === "CANCELLED" ? d.cancelReason : undefined;
    if (reason === "CANCELLED" && cancelReason !== USER_CANCEL) throw new Error("INVALID_CANCEL");
    try {
      await this.host.seal?.(scope,reason,typeof d.errMsg === 'string' ? d.errMsg : undefined,
        cancelReason === USER_CANCEL ? cancelReason : undefined);
      if (nonempty(d.wait?.waitId)) await this.host.revoke(scope,d.wait.waitId);
    } catch (error) {
      if (error instanceof Error && error.message === "ALREADY_COMMITTED") {
        const result = committedResult(error,d.deliveryId);
        if (result) {
          await this.move(scope,row,"VERIFYING",now,{committed:true,committedResult:result,stopReason:undefined});
          return;
        }
        // 封权端已知交付，重复请求仅用于同号查回；不可重新执行验收写操作。
        if ((d.stopRetries ?? 0) < 2) {
          await this.move(scope,row,"STOPPING",now+this.config.retryMs,{stopRetries:(d.stopRetries ?? 0)+1,stopAt:at,deliverySeen:true});
          return;
        }
        await this.unconfirmedDelivery(scope,row,at);
      } else if ((d.stopRetries ?? 0) < 2 && now < row.deadline) {
        await this.move(scope,row,"STOPPING",Math.min(row.deadline,now+this.config.retryMs),{stopAt:at,stopRetries:(d.stopRetries ?? 0)+1});
      } else if (d.deliverySeen) {
        await this.unconfirmedDelivery(scope,row,at);
      } else {
        // 宿主持续不可达不能让 CLI 停在 STOPPING；旧交付未决时重查封权后再通知，绝不冒充外部未执行。
        const event = outcome(scope,row,reason,at);
        event.sealPending = true;
        event.verifySealFirst = !!d.deliveryId && !d.deliveryRejected;
        if (nonempty(d.wait?.waitId)) event.waitId = d.wait.waitId;
        await this.move(scope,row,event.status,0,{stopAt:at,errorCode:event.errorCode ?? undefined,sealPending:true},event);
      }
      return;
    }
    // 只有封权已确认且未发生交付时才能发布停止日志，保存终态不等待日志接口。
    const event = outcome(scope, row, reason, at);
    await this.move(scope,row,event.status,0,{errorCode:event.errorCode ?? undefined},event);
  }

  private async unconfirmedDelivery(scope: Scope, row: Row, at: number) {
    const reason = "DELIVERY_UNCONFIRMED";
    const trace: Trace = { module:"runtime",method:"finishStop",phase:"DELIVERY",taskIds:[],deliveryId:state(row).deliveryId };
    const event = { ...outcome(scope,row,reason,at),trace };
    await this.move(scope,row,"FAILED",0,{errorCode:reason,trace,errMsg:event.errMsg},event);
  }

  /** 后台任务不接受回复授权，旧挑战也不得转回可执行状态。 */
  async reply(_scope: Scope, _body: Json): Promise<Json> {
    throw new Error("CONFLICT");
  }

  private async accept(scope:Scope,row:Row,result:TurnResult,delivered:string[]) {
    const d = state(row), out = result.decision;
    const now = await this.store.now(scope);
    const tasks = [...new Set([...d.tasks,...result.taskIds])];
    const checkpoint = row.tracking?.safeProgress;
    const safeProgress = recoveryProgress(recoveryProgress(d.safeProgress, checkpoint), result.safeProgress);
    if (now >= row.deadline) return this.stop(scope,row,"DEADLINE",{tasks,safeProgress});
    // 纠偏必须在同一次执行的预算内完成；模型自报、旧轮回执均不能授权失败或另起一轮。
    if (out.action === "FAIL" && (!nonempty(row.attemptId) || result.failRetryAttemptId !== row.attemptId))
      throw new Error("INVALID_DECISION");
    const confirmation = confirmationIssue(out.processedEventIds, delivered);
    if (confirmation) {
      console.error("LONG_TASK_INVALID_CONFIRMATION", confirmationLog(scope.runId, out.action,
        delivered, out.processedEventIds, confirmation));
      throw new Error("INVALID_CONFIRMATION");
    }
    const ids = Array.isArray(out.processedEventIds) ? out.processedEventIds as string[] : [];
    const processed = [...d.processed,...ids];
    // 只补安全计划与待办，当前决策的自定义字段和显式空数组优先。
    const current = out.progress ?? d.progress;
    const progress = safeProgress && (safeProgress.plan || safeProgress.todo) && (current == null || obj(current))
      ? { ...(safeProgress.plan ? { plan: safeProgress.plan } : {}), ...(safeProgress.todo ? { todo: safeProgress.todo } : {}),
          ...(out.progress == null ? { ...current, ...checkpoint } : current) }
      : current;
    // 决策原文照收；只有已采纳的失败决策可以直接作为本次失败原因。
    const errMsg = typeof out.errMsg === 'string' ? out.errMsg : undefined;
    const work = {tasks,progress,safeProgress,processed,userReply:undefined,wakeReason:undefined,output:out,
      ...(errMsg !== undefined ? {errMsg} : {})};
    if (out.action === "WAIT" && obj(out.wait)) {
      const wait = out.wait;
      const draftError = waitDraftError(wait, tasks);
      if (draftError) throw new Error(draftError);
      if (wait.mode === "TIMER") {
        const delay = Number(wait.wakeAfterSeconds ?? wait.timeoutSeconds);
        if (!Number.isSafeInteger(delay) || delay <= 0 || wait.taskIds !== undefined) throw new Error("INVALID_TIMER");
        return this.move(scope,row,"WAITING_TIMER",Math.min(row.deadline,now+delay*1000),work);
      }
      const targets = Array.isArray(wait.taskIds) ? wait.taskIds : [];
      const excluded = wait.mode !== "ANY" ? [] : d.facts.filter(f => processed.includes(f.eventId) && targets.includes(f.taskId)).map(f => f.factId);
      const spec = prepareWait(scope,randomUUID(),wait,tasks,excluded,String(d.start.scopeRef),now,row.deadline);
      const reg = await this.move(scope,row,"REGISTERING",now,{tasks,progress,safeProgress,wait:spec,pending:processed,
        output:out,userReply:undefined,wakeReason:undefined,...(errMsg !== undefined ? {errMsg} : {})});
      if (reg) await this.register(scope,reg);
      return;
    }
    if (out.action === "COMPLETE" && obj(out.evidence)) {
      const verifying = await this.move(scope,row,"VERIFYING",now,{...work,evidence:out.evidence,deliveryId:randomUUID(),deliveryRejected:false});
      if (verifying) await this.verify(scope,verifying);
      return;
    }
    if (out.action === "FAIL") return this.stop(scope,row,failedStopCode(out),work);
    throw new Error("INVALID_DECISION");
  }

  private async register(scope: Scope,row: Row) {
    setActivityPhase("REGISTERING");
    const d = state(row);
    try { await this.host.register(scope,d.wait!); } catch (error) {
      if (error instanceof Error && ["NO_WAITABLE_TASK", "INVALID_WAIT"].includes(error.message)) {
        await this.move(scope,row,"READY",await this.store.now(scope),{wait:undefined,pending:undefined,wakeReason:error.message});
      } else await this.move(scope,row,"REGISTERING",(await this.store.now(scope))+this.config.retryMs);
      return;
    }
    await this.move(scope,row,"WAITING",0,{processed:d.pending,pending:undefined});
  }

  private async verify(scope:Scope,row:Row) {
    setActivityPhase("VERIFYING");
    const d = state(row);
    const now = await this.store.now(scope);
    if (d.committed) {
      if (obj(d.committedResult)) {
        await this.move(scope,row,"SUCCESS",0,{result:d.committedResult,errorCode:undefined,trace:undefined});
      } else {
        await this.stop(scope,row,"DELIVERY_UNCONFIRMED");
      }
      return;
    }
    let receipt: Json;
    try { receipt=await this.host.verify(scope,d.deliveryId!,d.evidence!); } catch {
      await this.move(scope,row,"VERIFYING",now+this.config.retryMs); return;
    }
    if (receipt.accepted === true && obj(receipt.result)) {
      await this.move(scope,row,"SUCCESS",0,{result:receipt.result});
    } else if (receipt.accepted !== false) {
      await this.move(scope,row,"VERIFYING",now+this.config.retryMs);
    } else if (now >= row.deadline) await this.stop(scope,row,"DEADLINE");
    else await this.move(scope,row,"READY",now,{wakeReason:"MISSING_EVIDENCE",deliveryRejected:true,missingCriteria:receipt.missingCriteria,
      missingEvidence: receipt.missingEvidence});
  }

  /** 领取后执行；续租不改业务 revision，失联或失权立即停止继续出站。 */
  private async execute(scope:Scope,row:Row) {
    setActivityPhase("EXECUTING");
    const d = state(row);
    const events = d.facts.filter(f => !d.processed.includes(f.eventId)).map(f => ({...f.fact,eventId:f.eventId}));
    const deliveredEventIds = events.map(e=>e.eventId);
    // 每轮固定留痕本轮下发的事件编号（含空数组），便于回查确认失败与超时唤醒现场。
    console.error('LONG_TASK_DELIVERED_EVENT_IDS', JSON.stringify({ runId: scope.runId,
      attemptId: row.attemptId, claimVersion: row.claim, wakeReason: d.wakeReason ?? null, deliveredEventIds }));
    const control = new AbortController();
    let renewing: Promise<void> | undefined;
    const renew = async () => {
      try {
        if (!await this.store.renew(scope,row,this.config.leaseMs)) {
          console.error('LONG_TASK_LEASE_RENEW_REJECTED', row.claim, row.attemptId, row.leaseUntil);
          control.abort();
        }
      } catch (error) {
        console.error('LONG_TASK_LEASE_RENEW_ERROR', error instanceof Error ? error.message : String(error));
        control.abort();
      }
    };
    const lease = setInterval(() => {
      renewing ??= renew().finally(() => { renewing = undefined; });
    },Math.max(1,Math.floor(this.config.leaseMs/3)));
    try {
      const result = await this.host.execute({ scope,sessionId:d.sessionId,start:d.start,attemptId:row.attemptId,
        claimVersion:row.claim,deadlineAt:new Date(row.deadline).toISOString(),signal:control.signal,
        track: async (tracking, plan) => {
          // 只附加已确认的公开计划，不改变在途操作集合，也不触发额外领取。
          const safeProgress = recoveryProgress(row.tracking?.safeProgress, plan);
          const checkpoint = safeProgress ? { ...tracking, safeProgress } : tracking;
          if (!await this.store.track(scope,row,checkpoint)) throw new Error("TRACK_LOST");
          row.tracking = checkpoint;
        },
        continuation:{progress:d.progress,events,deliveredEventIds,taskIds:d.tasks,
          checkedOperations:d.checkedOperations,
          remainingTaskIds:d.remainingTaskIds,unknownTaskIds:d.unknownTaskIds, wakeReason:d.wakeReason,
          missingCriteria:d.missingCriteria,missingEvidence:d.missingEvidence,output:d.output} });
      if (!control.signal.aborted) await this.accept(scope,row,result,deliveredEventIds);
    } catch (err) {
      const code = failureCode(err) ?? (err instanceof Error && err.message.startsWith("SESSION_EVENT_")
        ? "SESSION_EVENT_FAILED" : "TURN_FAILED");
      await this.settleFailure(scope,row,code);
    } finally {
      clearInterval(lease);
      await renewing;
    }
  }

  /** 异常自报失败必须基于新快照：同 revision/claim/owner/attempt 且仍 IN_FLIGHT 才 CAS，不放宽扫描器快照保护。 */
  private async settleFailure(scope:Scope, row:Row, code:string) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const fresh = await this.store.load(scope);
      if (!fresh || fresh.status !== 'RUNNING' || fresh.inFlight !== true ||
          fresh.revision !== row.revision || fresh.claim !== row.claim ||
          fresh.owner !== row.owner || fresh.attemptId !== row.attemptId) return;
      const errMsg = fresh.tracking?.errMsg;
      if (fresh.tracking?.operations.length) {
        if (await this.beginCheck(scope,fresh,code,errMsg)) return;
        continue;
      }
      if (code === 'CATALOG_UNAVAILABLE') {
        const retried = Number(fresh.data.catalogRetry ?? 0);
        if (retried < 3) {
          const retryAt = (await this.store.now(scope)) + this.config.retryMs;
          if (await this.move(scope,fresh,'READY',retryAt,{catalogRetry:retried+1})) return;
          continue;
        }
      }
      const trace: Trace | undefined = code === 'CATALOG_UNAVAILABLE' ? { module: 'executor', method: 'createTurnExecutor', phase: 'CATALOG', taskIds: [] }
        : code === 'TURN_CLOSE_UNCONFIRMED' ? { module: 'executor', method: 'createTurnExecutor', phase: 'TURN_CLOSE', taskIds: [] }
        : fresh.tracking?.trace ?? { module: 'runtime', method: 'execute', phase: 'RUNTIME', taskIds: [] };
      try { await this.stop(scope,fresh,code,{trace, ...(errMsg !== undefined ? {errMsg} : {})}); return; }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'UNAVAILABLE') throw error;
      }
    }
    console.error('LONG_TASK_SETTLE_CONFLICT', code);
  }

  /** 冻结同一轮次的原操作集合，仅查宿主，不再派发原操作。 */
  private async beginCheck(scope: Scope, row: Row, code: string, errMsg?: string) {
    setActivityPhase("CHECKING");
    const now = await this.store.now(scope);
    const checking = row.tracking!;
    return this.move(scope,row,"CHECKING",now,{checking,trace:checking.trace,checkReason:code,lookupErrors:0,
      ...(errMsg !== undefined ? {errMsg} : {})});
  }

  /** 仅回灌逐项验证的终态事实；未受理、查无任务和未确认操作不冒充执行成功。 */
  private async checkOperations(scope: Scope, row: Row) {
    setActivityPhase("CHECKING");
    const d = state(row), operations = d.checking?.operations;
    const lookup: Trace = { module: "runtime", method: "checkOperations", phase: "RUNTIME", taskIds: operations?.flatMap(op => op.taskIds) ?? [] };
    lookup.taskIds = [...new Set(lookup.taskIds)];
    if (!operations?.length || !this.host.inspect) return this.stop(scope,row,"TASK_LOOKUP_FAILED",{trace:lookup});
    const now = await this.store.now(scope);
    let result: ReturnType<typeof inspectOperations>;
    try {
      const confirmed: Json[] = [];
      for (let index = 0; index < operations.length; index += 128) {
        const batch = operations.slice(index,index+128);
        const reply = await this.host.inspect(scope,{runId:scope.runId,sessionId:d.sessionId,attemptId:row.attemptId,claimVersion:row.claim,operations:batch});
        if (!Array.isArray(reply.operations)) throw new Error("TASK_LOOKUP_FAILED");
        inspectOperations(batch,reply);
        confirmed.push(...reply.operations);
      }
      result = inspectOperations(operations,{operations:confirmed});
    } catch {
      const errors = Number(d.lookupErrors ?? 0) + 1;
      if (errors >= 3) return this.stop(scope,row,"TASK_LOOKUP_FAILED",{trace:lookup});
      return this.move(scope,row,"CHECKING",now+this.config.retryMs,{lookupErrors:errors,trace:lookup});
    }
    const tasks = [...new Set([...d.tasks,...result.confirmed.flatMap(entry => entry.tasks.map(task => task.taskId))])];
    const trace = (op: Operation): Trace => ({ ...op, providerKind:"remote",phase:"TOOL_RECEIPT" });
    const facts = { tasks, checkedFacts: result.confirmed };
    if (result.pending) {
      const confirmed = new Map(result.confirmed.map(item => [item.operationId, item]));
      const tracked = operations.map(op => {
        const receipt = confirmed.get(op.operationId);
        return !receipt ? op : { ...op, taskIds: receipt.tasks.map(task => task.taskId), userTaskId: receipt.userTaskId };
      });
      const current = trace(result.pending);
      return this.move(scope,row,"CHECKING",Math.min(row.deadline,now+this.config.retryMs),{...facts,trace:current,
        checking:{...d.checking!,operations:tracked},lookupErrors:0});
    }
    if (result.missing?.error === "OPERATION_UNCONFIRMED" && Number(d.missingChecks ?? 0) < 2) {
      return this.move(scope,row,"CHECKING",Math.min(row.deadline,now+this.config.retryMs),{...facts,
        trace:trace(result.missing.operation),missingChecks:Number(d.missingChecks ?? 0)+1});
    }
    if (result.missing) return this.stop(scope,row,result.missing.error,{...facts,trace:trace(result.missing.operation)});
    const cause = String(d.checkReason);
    if (!["TURN_FAILED","LEASE_EXPIRED","SESSION_EVENT_FAILED","TURN_CLOSE_UNCONFIRMED"].includes(cause)) {
      return this.stop(scope,row,cause,{...facts,trace:d.checking?.trace});
    }
    const checkedOperations = [...(d.checkedOperations ?? []), ...result.confirmed];
    return this.move(scope,row,"READY",now,{tasks,checkedOperations,checking:undefined,trace:undefined,
      checkReason:undefined,missingChecks:undefined,wakeReason:"OPERATIONS_CHECKED"});
  }

  /** 独立于任务领取的有界投递批次，慢日志请求不阻挡其他任务。 */
  async flushOutcomes() {
    const report = this.host.outcome;
    if (!report) return;
    const entries = await this.store.pendingOutcomes(this.config.batch, this.config.retryMs);
    const deliveries = await Promise.allSettled(entries.map(async entry => {
      const reason = outcomeReason(entry.event);
      try {
        const { event, scope } = entry;
        const retrySeal = async () => {
          await this.host.seal?.(scope,reason, event.errMsg, event.cancelReason);
          if (event.waitId) await this.host.revoke(scope,event.waitId);
        };
        if (event.verifySealFirst) await retrySeal();
        await report.call(this.host, scope, event);
        if (event.sealPending && !event.verifySealFirst) await retrySeal();
        await this.store.confirmOutcome(entry);
      } catch (error) {
        if (entry.event.receiptChecks || (error instanceof Error && error.message === "ALREADY_COMMITTED")) {
          // 宿主确认交付已提交，只查询原交付回执，不能用停止日志覆盖业务成功。
          const current = await this.read(entry.scope);
          const result = committedResult(error,state(current).deliveryId);
          if (current.data.sealPending && result) {
            await this.store.confirmOutcome(entry, result);
            return;
          }
          if (current.data.sealPending) {
            // 首次看到宿主已交付后最多再核两次，原子替换待办，进程退出不重置上限。
            const receiptChecks = (entry.event.receiptChecks ?? 0) + 1;
            const next: Outcome = receiptChecks < 3 ? { ...entry.event, receiptChecks, verifySealFirst:true } : {
              ...outcome(entry.scope,current,"DELIVERY_UNCONFIRMED",entry.event.at),
              trace: { module:"runtime",method:"finishStop",phase:"DELIVERY",taskIds:[],deliveryId:state(current).deliveryId },
            };
            await this.store.confirmOutcome(entry, undefined, next);
            return;
          }
        }
        console.error("LONG_TASK_OUTCOME_UNCONFIRMED", entry.event.eventId);
      }
    }));
    const failure = deliveries.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  private async advance(scope:Scope) {
    const row = await this.read(scope);
    if (final.has(row.status)) return;
    const now = await this.store.now(scope);
    if (row.status === "STOPPING") {
      if (row.dueAt <= now) await this.finishStop(scope,row);
      return;
    }
    // 旧等待及已由旧回复排队的任务只能封权失败，不可续费执行或作为截止超时唤醒。
    if (row.status === "WAITING_USER" || (row.status === "READY" && row.data.wakeReason === "USER_REPLY")) {
      await this.stop(scope,row,"INVALID_DECISION",{question:undefined,challengeId:undefined,userReply:undefined});
      return;
    }
    if (now >= row.deadline && !row.data.committed) {
      await this.stop(scope,row,row.status === "CHECKING" ? (row.data.lookupErrors ? "TASK_LOOKUP_FAILED" : "TASK_WAIT_TIMEOUT") : "DEADLINE"); return;
    }
    if (row.status === "RUNNING" && row.leaseUntil <= now) {
      if (row.inFlight && row.tracking?.operations.length) await this.beginCheck(scope,row,"LEASE_EXPIRED");
      else if (row.inFlight) await this.stop(scope,row,"LEASE_EXPIRED");
      else await this.move(scope,row,"READY",now);
      return;
    }
    if (!row.dueAt || row.dueAt > now) return;
    switch (row.status) {
      case "CHECKING": await this.checkOperations(scope,row); break;
      case "WAITING_TIMER": await this.move(scope,row,"READY",now,{wakeReason:"TIMER"}); break;
      case "REGISTERING": await this.register(scope,row); break;
      case "VERIFYING": await this.verify(scope,row); break;
      case "READY": {
        if (row.claim >= runLimits(state(row).start.limits).maxTurns) {
          await this.stop(scope,row,"TURN_LIMIT"); return;
        }
        const claimed = await this.store.claim(scope,row.revision,this.config.owner,randomUUID(),this.config.leaseMs);
        if (claimed && await this.store.fence(scope,claimed)) await this.execute(scope,claimed);
      }
    }
  }

  /** 串行扫描，但只占用尚未释放的执行槽；活跃任务仍可能出现在非消费式到期索引中。 */
  private async scan(signal?: AbortSignal): Promise<Promise<boolean>[]> {
    if (this.scanning || signal?.aborted || this.active.size >= this.config.batch) return [];
    this.scanning = true;
    try {
      const due = await this.store.due(this.config.batch);
      const started: Promise<boolean>[] = [];
      for (const scope of due) {
        if (signal?.aborted || this.active.size >= this.config.batch) break;
        const key = JSON.stringify([scope.providerId, scope.tenantId, scope.runId]);
        if (this.active.has(key)) continue;
        const slot = this.activity?.open(scope.runId);
        const advancing = slot ? slot.run(() => this.advance(scope)) : this.advance(scope);
        const work = advancing.then(() => true, () => {
          // 仅记录可关联的作用域摘要，不输出异常原文或租户信息。
          console.error("LONG_TASK_ADVANCE_FAILED", createHash("sha256").update(key).digest("hex"));
          return false;
        }).finally(() => { this.active.delete(key); slot?.release(); });
        this.active.set(key, work);
        started.push(work);
      }
      return started;
    } finally { this.scanning = false; }
  }

  /** 周期调度只等扫描完成，任务由在途表持有，下一次扫描可补空位。 */
  async dispatch(signal?: AbortSignal): Promise<void> {
    await this.scan(signal);
  }

  /** 停止排程并等待扫描结束后调用，此时不会再产生新任务。 */
  async drain(): Promise<void> {
    await Promise.all(this.active.values());
  }

  /** 单次推进等待本次派发的任务，向调用者报告失败。 */
  async tick(): Promise<void> {
    const results = await Promise.all(await this.scan());
    if (results.includes(false)) throw new Error("LONG_TASK_TICK_FAILED");
  }
}
