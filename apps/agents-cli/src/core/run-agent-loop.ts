import type { LLMResponse, ToolCall } from "../types/index.js";
import type { AgentSessionEngine } from "./session/session-engine.js";

/** 共用轮次调度。调用方提供模型和执行权限，循环本身不加载会话或工作区。 */
export async function runAgentLoop(input: {
  session: AgentSessionEngine;
  maxTurns: number;
  checkAbort: () => void;
  infer: () => Promise<LLMResponse>;
  onBlocked?: () => void;
  inspect?: (response: LLMResponse, turn: number) => Promise<"wait" | "blocked" | "accept">;
  execute: (calls: ToolCall[], turn: number) => Promise<"wait" | "next">;
}) {
  let lastText = "";
  for (let turn = 0; turn < input.maxTurns; turn++) {
    input.checkAbort();
    const response = await input.infer();
    input.checkAbort();
    const { text, toolCalls } = response;
    input.session.recordTurn(text, toolCalls.length);
    const decision = await input.inspect?.(response, turn);
    input.checkAbort();
    if (decision === "wait") {
      turn--;
      continue;
    }
    if (text) lastText = text;
    input.session.appendAssistantMessage(text, toolCalls);
    if (decision === "blocked") {
      input.onBlocked?.();
      turn--;
      continue;
    }
    if (!toolCalls.length) return { finished: true, lastText };
    input.checkAbort();
    const outcome = await input.execute(toolCalls, turn);
    input.checkAbort();
    if (outcome === "wait") turn--;
  }
  return { finished: false, lastText };
}
