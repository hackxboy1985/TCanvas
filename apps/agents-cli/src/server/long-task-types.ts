/** 长任务的共享模型。作用域由受信路由绑定，运行记录不包含连接凭据。 */
export type Scope={providerId:string;tenantId:string;runId:string};
export type Json=Record<string,unknown>;
export type Status="READY"|"RUNNING"|"REGISTERING"|"WAITING"|"WAITING_TIMER"|"WAITING_USER"|"STOPPING"|"VERIFYING"|"UNKNOWN"|"CANCELLED"|"FAILED"|"SUCCESS";
export type Row={status:Status; revision:number; claim:number; dueAt:number; deadline:number; owner:string; attemptId:string; leaseUntil:number; inFlight?:boolean; data:Json};
export interface RunStore{ fence(scope:Scope,row:Row):Promise<boolean>; now(scope:Scope):Promise<number>; load(scope:Scope):Promise<Row|null>; create(scope:Scope,row:Row):Promise<boolean>; save(scope:Scope,previous:Row,next:Row):Promise<boolean>; claim(scope:Scope,revision:number,owner:string,attemptId:string,leaseMs:number):Promise<Row|null>; renew(scope:Scope,row:Row,leaseMs:number):Promise<boolean>; due(limit:number):Promise<Scope[]>; }
export type Invocation={scope:Scope;sessionId:string;attemptId:string;claimVersion:number;deadlineAt:string;start:Json;continuation:Json;signal:AbortSignal};
export type TurnResult={decision:Json;taskIds:string[]};
export interface HostPort {
  execute(input: Invocation): Promise<TurnResult>;
  register(scope: Scope, spec: Json): Promise<void>;
  revoke(scope: Scope, waitId: string): Promise<void>;
  verify(scope: Scope, deliveryId: string, evidence: Json): Promise<Json>;
  seal?(scope: Scope, reasonCode: string): Promise<void>;
}
export interface RunCommands{start(scope:Scope,body:Json):Promise<Json>;get(scope:Scope):Promise<Json>;wake(scope:Scope,body:Json):Promise<Json>;cancel(scope:Scope,body:Json):Promise<Json>;reply(scope:Scope,body:Json):Promise<Json>;reconcile(scope:Scope,body:Json):Promise<Json>;}
