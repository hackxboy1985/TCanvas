import type { RunLimits } from "./long-task-limits.js";
import type { Tracking } from "./long-task-operations.js";
import type { Outcome, PendingOutcome } from "./long-task-stop.js";

/** 长任务的共享模型。作用域由受信路由绑定，运行记录不包含连接凭据。 */
export type Scope={providerId:string;tenantId:string;runId:string};
export type Json=Record<string,unknown>;
export type Status="READY"|"RUNNING"|"CHECKING"|"REGISTERING"|"WAITING"|"WAITING_TIMER"|"WAITING_USER"|"STOPPING"|"VERIFYING"|"UNKNOWN"|"CANCELLED"|"FAILED"|"SUCCESS";
export type Row={status:Status; revision:number; claim:number; dueAt:number; deadline:number; owner:string; attemptId:string; leaseUntil:number; inFlight?:boolean; tracking?:Tracking & {safeProgress?:Json};trackingRef?:string; data:Json};
export interface RunStore{ fence(scope:Scope,row:Row):Promise<boolean>; now(scope:Scope):Promise<number>; load(scope:Scope):Promise<Row|null>; create(scope:Scope,row:Row):Promise<boolean>; save(scope:Scope,previous:Row,next:Row,outcome?:Outcome):Promise<boolean>; claim(scope:Scope,revision:number,owner:string,attemptId:string,leaseMs:number):Promise<Row|null>; renew(scope:Scope,row:Row,leaseMs:number):Promise<boolean>; due(limit:number):Promise<Scope[]>;
  /** 追踪信息受当前租约保护；最终状态与待发通知同槽入队。 */
  track(scope: Scope, row: Row, tracking: Tracking): Promise<boolean>;
  pendingOutcomes(limit: number, retryMs: number): Promise<PendingOutcome[]>;
  confirmOutcome(entry: PendingOutcome, delivered?: Json, replacement?: Outcome): Promise<void>;
}
export type Invocation={scope:Scope;sessionId:string;attemptId:string;claimVersion:number;deadlineAt:string;start:Json;continuation:Json;signal:AbortSignal; track?:(tracking:Tracking,safeProgress?:Json)=>Promise<void>};
/** 仅传递运行时确认的等待类别，不暴露订阅标识、任务列表或模型原文。 */
export type WaitReason = "TASK_ALL" | "TASK_ANY" | "TIMER" | "OPERATION_CHECK";
/** 安全进度由执行器使用当轮真实凭据脱敏；仅供恢复接续。 */
export type TurnResult = {
  decision: Json;
  taskIds: string[];
  safeProgress?: Json;
  /** 仅执行器在本次 FAIL 实际纠偏重试后写入，禁止从模型决策复制。 */
  failRetryAttemptId?: string;
};
export interface HostPort {
  /** 计量端口在入队之前校验整单额度；执行时仍按冻结值复核。 */
  checkBudget?(limits: RunLimits): void;
  execute(input: Invocation): Promise<TurnResult>;
  register(scope: Scope, spec: Json): Promise<void>;
  revoke(scope: Scope, waitId: string): Promise<void>;
  verify(scope: Scope, deliveryId: string, evidence: Json): Promise<Json>;
  seal?(scope: Scope, reasonCode: string, errMsg?: string): Promise<void>;
  inspect?(scope: Scope, body: Json): Promise<Json>;
  outcome?(scope: Scope, event: Outcome): Promise<void>;
}
export interface RunCommands {
  checkLimits(scope: Scope, body: Json): Promise<Json>;
  start(scope: Scope, body: Json): Promise<Json>;
  get(scope: Scope): Promise<Json>;
  wake(scope: Scope, body: Json): Promise<Json>;
  cancel(scope: Scope, body: Json): Promise<Json>;
  reply(scope: Scope, body: Json): Promise<Json>;
  reconcile(scope: Scope, body: Json): Promise<Json>;
}
