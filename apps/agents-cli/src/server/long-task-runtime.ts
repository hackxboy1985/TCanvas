import { createHash, randomUUID } from "node:crypto";
import type { HostPort, Json, Row, RunCommands, RunStore, Scope, Status, TurnResult } from "./long-task-types.js";
import { prepareWait, validateWake, waitDraftError } from "./long-task-wait.js";

type Config = { owner: string; leaseMs: number; retryMs: number; batch: number; maxTurns: number };
type Fact = { taskId: string; factId: string; eventId: string; fact: Json };
type State = Json & { start: Json; sessionId: string; tasks: string[]; facts: Fact[]; processed: string[];
  receipts: {id: string; digest: string}[]; progress?: Json; wait?: Json; pending?: string[];
  challengeId?: string; evidence?: Json; deliveryId?: string; errorCode?: string; result?: Json };
const final = new Set<Status>(["SUCCESS", "FAILED", "CANCELLED"]);
const obj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.trim() === v;
const digest = (body: Json) => createHash("sha256").update(JSON.stringify(body, (_, v: unknown) =>
  obj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest("hex");
/** 递归排序的对象规范化：用于比较旧 start 的公开输入边界，避免因字段顺序误判。 */
const canonical = (value: unknown): string => JSON.stringify(value ?? null, (_, v: unknown) =>
  obj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const state = (row: Row) => row.data as State;

/** 整单控制器只保存服务端配置；每次状态迁移基于共享快照。 */
export class LongTaskRuntime implements RunCommands {
  constructor(private store: RunStore, private host: HostPort, private config: Config) {
    if (!nonempty(config.owner) || !/^[A-Za-z0-9_-]+$/.test(config.owner) || [config.retryMs, config.batch, config.leaseMs, config.maxTurns]
      .some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error("INVALID_RUNTIME_CONFIG");
  }

  private async read(scope: Scope) {
    const row = await this.store.load(scope);
    if (!row) throw new Error("NOT_FOUND");
    return row;
  }

  private view(scope: Scope, row: Row): Json {
    const d = state(row);
    return { runId: scope.runId, sessionId: d.sessionId, status: row.status, revision: row.revision, claim: row.claim,
      attemptId: row.attemptId,
      challengeId: d.challengeId, question: d.question, errorCode: d.errorCode,
      result: row.status === "SUCCESS" ? d.result : undefined };
  }

  async start(scope: Scope, body: Json) {
    if (![body.goal, body.scopeRef, body.requestId, body.deadlineAt].every(nonempty) ||
        body.runId !== undefined && body.runId !== scope.runId) throw new Error("INVALID_START");
    const deadline = Date.parse(String(body.deadlineAt));
    const previous = await this.store.load(scope);
    if (!previous) {
      const now = await this.store.now(scope);
      if (!Number.isSafeInteger(deadline) || deadline <= now) throw new Error("INVALID_DEADLINE");
      const recovery = await this.recoverySession(scope, body, deadline);
      const sessionId = recovery?.sessionId ?? scope.runId;
      const data: State = { start: body, sessionId, tasks: [], facts: [], processed: [], receipts: [] };
      await this.store.create(scope, { status: "READY", revision: 1, claim: recovery?.claim ?? 0, dueAt: now, deadline,
        owner: "", attemptId: "", leaseUntil: 0, data });
    }
    const row = previous ?? await this.store.load(scope);
    if (!row) throw new Error("INVALID_DEADLINE");
    if (row.data.tombstone === true) return this.view(scope,row);
    if (digest(state(row).start) !== digest(body)) throw new Error("CONFLICT");
    return this.view(scope, row);
  }

  /** 显式恢复只关联同 scope/goal/input 的旧 FAILED 执行；只读旧快照，不复制授权/已处理事件/输出。 */
  private async recoverySession(scope: Scope, body: Json, deadline: number)
      : Promise<{ sessionId: string; claim: number } | null> {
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
    if (oldStart.scopeRef !== body.scopeRef || oldStart.goal !== body.goal ||
        oldStart.entryRef !== body.entryRef || oldStart.toolSetRef !== body.toolSetRef ||
        canonical(oldStart.locale) !== canonical(body.locale) ||
        canonical(oldStart.inputRefs) !== canonical(body.inputRefs) ||
        canonical(oldStart.limits) !== canonical(body.limits) ||
        canonical(oldStart.expectedDelivery) !== canonical(body.expectedDelivery)) throw new Error("INVALID_RECOVERY");
    if (!Number.isSafeInteger(deadline) || deadline > old.deadline) throw new Error("INVALID_RECOVERY");
    return { sessionId: state(old).sessionId, claim: old.claim };
  }

  async get(scope: Scope) { return this.view(scope, await this.read(scope)); }

  private async move(scope: Scope, row: Row, status: Status, dueAt: number, changes: Json = {}) {
    const next = { ...row, revision: row.revision + 1, status, dueAt, data: { ...row.data, ...changes } };
    return await this.store.save(scope, row, next) ? next : null;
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
    if (!nonempty(body.commandId) || !Number.isSafeInteger(body.cancelEpoch) || Number(body.cancelEpoch) <= 0)
      throw new Error("INVALID_CANCEL");
    let current = await this.store.load(scope);
    const cancelDigest = digest(body);
    if (!current) {
      // 取消先到时保留墓碑，迟到的启动不能再次创建任务。
      const now = await this.store.now(scope);
      await this.store.create(scope, {status:"CANCELLED", revision:1, claim:0, deadline:now, dueAt:0,
        owner:"",attemptId:"",leaseUntil:0,data:{sessionId:scope.runId, cancelDigest,tombstone:true}});
      current = await this.read(scope);
    }
    if (current.data.cancelDigest === cancelDigest) return this.view(scope,current);
    if (final.has(current.status) || current.status === "STOPPING") throw new Error("CONFLICT");
    await this.stop(scope,current,"CANCELLED",{cancelDigest});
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
      if (now >= row.deadline || row.claim >= this.config.maxTurns) throw new Error("CONFLICT");
      const next = await this.move(scope, row, "READY", now, { reconciles: [...used,
        { commandId, expectedRevision, attemptId }], errorCode: undefined });
      if (next) return this.view(scope, next);
    }
    throw new Error("UNAVAILABLE");
  }

  /** 先持久化停止意图，再撤销宿主授权，断网可由其它副本继续。 */
  private async stop(scope: Scope, row: Row, reason: string, changes: Json = {}) {
    const next = await this.move(scope,row,"STOPPING",await this.store.now(scope),{...changes,stopReason:reason});
    if (!next) throw new Error("UNAVAILABLE");
    await this.finishStop(scope,next);
  }

  private async finishStop(scope: Scope, row: Row) {
    const d = state(row);
    const now = await this.store.now(scope);
    const reason = String(d.stopReason);
    try {
      await this.host.seal?.(scope,reason);
      if (nonempty(d.wait?.waitId)) await this.host.revoke(scope,d.wait.waitId);
    } catch (error) {
      if (error instanceof Error && error.message === "ALREADY_COMMITTED" && d.deliveryId) {
        await this.move(scope,row,"VERIFYING",now,{committed:true});
      } else await this.move(scope,row,"STOPPING",now+this.config.retryMs);
      return;
    }
    if (reason === "CANCELLED") await this.move(scope,row,"CANCELLED",0);
    else await this.move(scope,row,"FAILED",0,{errorCode:reason});
  }

  async reply(scope: Scope, body: Json) {
    const row = await this.read(scope);
    if (row.data.replyDigest === digest(body)) return this.view(scope,row);
    if (row.status !== "WAITING_USER" || body.expectedRevision !== row.revision || body.challengeId !== row.data.challengeId)
      throw new Error("CONFLICT");
    if (!nonempty(body.replyId) || !nonempty(body.answerRef) ||
        Object.keys(body).some(key => !["replyId", "challengeId", "answerRef", "expectedRevision"].includes(key)))
      throw new Error("INVALID_REPLY");
    const next = await this.move(scope,row,"READY",await this.store.now(scope),{userReply:body,replyDigest:digest(body),
      challengeId:undefined, question:undefined,wakeReason:"USER_REPLY"});
    if (!next) throw new Error("CONFLICT");
    return this.view(scope,next);
  }

  private async accept(scope:Scope,row:Row,result:TurnResult,delivered:string[]) {
    const d = state(row), out = result.decision;
    const now = await this.store.now(scope);
    const ids = out.processedEventIds ?? [];
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !delivered.includes(id)))
      throw new Error("INVALID_CONFIRMATION");
    const processed = [...d.processed,...ids];
    const tasks = [...new Set([...d.tasks,...result.taskIds])];
    const progress = out.progress ?? d.progress;
    const work = {tasks,progress,processed,userReply:undefined,wakeReason:undefined,output:out};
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
      const reg = await this.move(scope,row,"REGISTERING",now,{tasks,progress,wait:spec,pending:processed,
        output:out,userReply:undefined,wakeReason:undefined});
      if (reg) await this.register(scope,reg);
      return;
    }
    if (out.action === "WAIT_USER" && nonempty(out.question))
      return this.move(scope,row,"WAITING_USER",0,{...work,question:out.question,challengeId:randomUUID()});
    if (out.action === "COMPLETE" && obj(out.evidence)) {
      const verifying = await this.move(scope,row,"VERIFYING",now,{...work,evidence:out.evidence,deliveryId:randomUUID()});
      if (verifying) await this.verify(scope,verifying);
      return;
    }
    if (out.action === "FAIL") return this.stop(scope,row,"AGENT_FAILED",work);
    throw new Error("INVALID_DECISION");
  }

  private async register(scope: Scope,row: Row) {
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
    const d = state(row);
    const now = await this.store.now(scope);
    let receipt: Json;
    try { receipt=await this.host.verify(scope,d.deliveryId!,d.evidence!); } catch {
      await this.move(scope,row,"VERIFYING",now+this.config.retryMs); return;
    }
    if (receipt.accepted === true && obj(receipt.result)) {
      await this.move(scope,row,"SUCCESS",0,{result:receipt.result});
    } else if (receipt.accepted !== false || d.committed) {
      await this.move(scope,row,"VERIFYING",now+this.config.retryMs);
    } else if (now >= row.deadline) await this.stop(scope,row,"DEADLINE");
    else await this.move(scope,row,"READY",now,{wakeReason:"MISSING_EVIDENCE",missingCriteria:receipt.missingCriteria,
      missingEvidence: receipt.missingEvidence});
  }

  /** 领取后执行；续租不改业务 revision，失联或失权立即停止继续出站。 */
  private async execute(scope:Scope,row:Row) {
    const d = state(row);
    const events = d.facts.filter(f => !d.processed.includes(f.eventId)).map(f => ({...f.fact,eventId:f.eventId}));
    const deliveredEventIds = events.map(e=>e.eventId);
    const control = new AbortController();
    let renewing = false;
    const lease = setInterval(async () => {
      if (renewing) return;
      renewing = true;
      try {
        if (!await this.store.renew(scope,row,this.config.leaseMs)) {
          console.error('LONG_TASK_LEASE_RENEW_REJECTED', row.claim, row.attemptId, row.leaseUntil);
          control.abort();
        }
      } catch (error) {
        console.error('LONG_TASK_LEASE_RENEW_ERROR', error instanceof Error ? error.message : String(error));
        control.abort();
      } finally { renewing = false; }
    },Math.max(1,Math.floor(this.config.leaseMs/3)));
    try {
      const result = await this.host.execute({ scope,sessionId:d.sessionId,start:d.start,attemptId:row.attemptId,
        claimVersion:row.claim,deadlineAt:new Date(row.deadline).toISOString(),signal:control.signal,
        continuation:{progress:d.progress,events,deliveredEventIds,taskIds:d.tasks,
          remainingTaskIds:d.remainingTaskIds,unknownTaskIds:d.unknownTaskIds, wakeReason:d.wakeReason,
          userReply:d.userReply,missingCriteria:d.missingCriteria,missingEvidence:d.missingEvidence,output:d.output} });
      if (!control.signal.aborted) await this.accept(scope,row,result,deliveredEventIds);
    } catch (err) {
      const code = err instanceof Error && ["INVALID_DECISION","INVALID_CONFIRMATION","INVALID_WAIT","INVALID_TIMER","CATALOG_UNAVAILABLE"].includes(err.message)
        ? err.message : "TURN_OUTCOME_UNKNOWN";
      await this.settleFailure(scope,row,code);
    } finally { clearInterval(lease); }
  }

  /** 异常自报失败必须基于新快照：同 revision/claim/owner/attempt 且仍 IN_FLIGHT 才 CAS，不放宽扫描器快照保护。 */
  private async settleFailure(scope:Scope, row:Row, code:string) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const fresh = await this.store.load(scope);
      if (!fresh || fresh.status !== 'RUNNING' || fresh.inFlight !== true ||
          fresh.revision !== row.revision || fresh.claim !== row.claim ||
          fresh.owner !== row.owner || fresh.attemptId !== row.attemptId) return;
      if (code === 'TURN_OUTCOME_UNKNOWN') {
        if (await this.move(scope,fresh,'UNKNOWN',0,{errorCode:code})) return;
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
      try { await this.stop(scope,fresh,code); return; }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'UNAVAILABLE') throw error;
      }
    }
    console.error('LONG_TASK_SETTLE_CONFLICT', code);
  }

  private async advance(scope:Scope) {
    const row = await this.read(scope);
    if (final.has(row.status)) return;
    const now = await this.store.now(scope);
    if (row.status === "STOPPING") {
      if (row.dueAt <= now) await this.finishStop(scope,row);
      return;
    }
    if (now >= row.deadline && !row.data.committed) {
      await this.stop(scope,row,"DEADLINE"); return;
    }
    if (row.status === "RUNNING" && row.leaseUntil <= now) {
      if (row.inFlight) await this.move(scope,row,"UNKNOWN",0,{errorCode:"LEASE_EXPIRED"});
      else await this.move(scope,row,"READY",now);
      return;
    }
    if (!row.dueAt || row.dueAt > now) return;
    switch (row.status) {
      case "WAITING_TIMER": await this.move(scope,row,"READY",now,{wakeReason:"TIMER"}); break;
      case "REGISTERING": await this.register(scope,row); break;
      case "VERIFYING": await this.verify(scope,row); break;
      case "READY": {
        if (row.claim >= this.config.maxTurns) {
          await this.stop(scope,row,"TURN_LIMIT"); return;
        }
        const claimed = await this.store.claim(scope,row.revision,this.config.owner,randomUUID(),this.config.leaseMs);
        if (claimed && await this.store.fence(scope,claimed)) await this.execute(scope,claimed);
      }
    }
  }

  /** 批量上限来自服务端，并行任务相互隔离；运行失败保留运行记录。 */
  async tick(): Promise<void> {
    const due = await this.store.due(this.config.batch);
    const results = await Promise.allSettled(due.map(s => this.advance(s)));
    if (results.some(r => r.status === "rejected")) throw new Error("LONG_TASK_TICK_FAILED");
  }
}
