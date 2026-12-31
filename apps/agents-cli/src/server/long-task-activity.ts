import { AsyncLocalStorage } from "node:async_hooks";

/** 限制跨实例快照的明细体积；占槽数和请求数始终按全量统计。 */
export const MAX_ACTIVITY_TASKS = 100;
export const MAX_ACTIVITY_RUN_ID = 128;
export const ACTIVITY_PHASES = ["ADVANCING", "MODEL", "TOOL", "EXECUTING", "VERIFYING", "CHECKING", "REGISTERING", "STOPPING"] as const;
export type ActivityPhase = typeof ACTIVITY_PHASES[number];
export type ActivityTask = { runId: string; phase: ActivityPhase; startedAt: number };
const validId = /^[A-Za-z0-9_~:-][A-Za-z0-9._~:-]*$/;

/** 仅绑定本次调度，不保留任务输入、租户、请求或响应。 */
const current = new AsyncLocalStorage<Slot>();
type Slot = ActivityTask & { MODEL: number; TOOL: number };

/** 切换当前槽的基础阶段；不在扫描器内的控制请求不会创建槽。 */
export function setActivityPhase(phase: Exclude<ActivityPhase, "MODEL" | "TOOL">): void {
  const slot = current.getStore();
  if (slot) slot.phase = phase;
}

/** 返回本次出站请求的幂等结束回调，允许同一调度内多个请求并行或乱序结束。 */
export function beginActivityRequest(kind: "MODEL" | "TOOL") {
  const slot = current.getStore();
  if (!slot) return;
  slot[kind]++;
  let ended = false;
  return () => {
    if (!ended) slot[kind]--;
    ended = true;
  };
}

/** 只观察本进程长任务运行时的实际调度，不参与领取、续租或执行决策。 */
export class LongTaskActivity {
  private readonly slots = new Set<Slot>();

  /** 以槽对象隔离不同调度；释放与运行时在途表删除使用同一个 finally。 */
  open(runId: string) {
    const slot: Slot = { runId, startedAt: Date.now(), phase: "ADVANCING", MODEL: 0, TOOL: 0 };
    this.slots.add(slot);
    return {
      run: <T>(advance: () => T) => current.run(slot, advance),
      release: () => this.slots.delete(slot),
    };
  }

  /** 只投影协议字段；真实请求优先展示，结束后恢复该槽的基础阶段。 */
  snapshot() {
    const tasks: ActivityTask[] = [];
    let modelActive = 0, toolActive = 0;
    for (const { runId, startedAt, phase, MODEL, TOOL } of this.slots) {
      modelActive += MODEL;
      toolActive += TOOL;
      if (tasks.length >= MAX_ACTIVITY_TASKS || runId.length > MAX_ACTIVITY_RUN_ID || !validId.test(runId)) continue;
      tasks.push({ runId, startedAt, phase: MODEL ? "MODEL" : TOOL ? "TOOL" : phase });
    }
    return { active: this.slots.size, modelActive, toolActive, tasks, truncated: tasks.length < this.slots.size };
  }
}
