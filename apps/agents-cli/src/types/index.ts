export type Role = "user" | "assistant" | "tool";

export type Message = {
  role: Role;
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  ephemeral?: boolean;
  /** 落盘/对外序列化时用于替换 content 的文本（远程工具正文不进历史） */
  persistedContent?: string;
};

export type ToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type RemoteToolDefinition = ToolDefinition & {
  /** 历史持久化策略：placeholder=落盘时用占位文本替换结果正文（当前 run 内仍可见全文） */
  historyPolicy?: "full" | "placeholder";
  /** trace/SSE 输出策略：summary=只输出摘要，不下发正文 */
  traceOutput?: "full" | "summary";
  /** historyPolicy=placeholder 时的占位文本（由远程工具定义提供） */
  historyPlaceholder?: string;
};

export type ToolCall = {
  id: string;
  name: string;
  arguments: string;
};

export type ArtifactRef = {
  id: string;
  kind: string;
  path?: string;
  summary?: string;
};

export type CapabilityBudget = {
  maxToolCalls: number;
  maxTokens: number;
  maxWallTimeMs: number;
};

export type CapabilityGrant = {
  tools: string[];
  readableRoots: string[];
  writableRoots: string[];
  network: "none" | "approved";
  budgets: CapabilityBudget;
};

export type ContextSourceKind =
  | "persona"
  | "workspace_rules"
  | "system_snapshot"
  | "memory"
  | "runtime_diagnostics"
  | "generation_contract"
  | "canvas_capability"
  | "request_scope";

export type ContextSourceDiagnostic = {
  id: string;
  kind: ContextSourceKind;
  summary: string;
  chars: number;
  budgetChars: number;
  truncated: boolean;
};

export type ContextDiagnostics = {
  totalChars: number;
  totalBudgetChars: number;
  sources: ContextSourceDiagnostic[];
};

export type CapabilityProviderKind = "local" | "remote" | "mcp" | "skill";

export type CapabilityProviderSnapshot = {
  kind: CapabilityProviderKind;
  name: string;
  toolNames: string[];
  toolCount: number;
};

export type CapabilitySnapshot = {
  providers: CapabilityProviderSnapshot[];
  exposedToolNames: string[];
  exposedTeamToolNames: string[];
};

export type ToolPolicyVerdict = "allow" | "deny" | "requires_approval";

export type ToolPolicyScope = "tool" | "path" | "command";

export type ToolPolicySource = "system" | "project" | "user" | "request" | "runtime_grant";

export type ToolPolicyDecision = {
  verdict: ToolPolicyVerdict;
  reason: string;
  source: ToolPolicySource;
  scope: ToolPolicyScope;
};

export type ToolPolicySummary = {
  totalDecisions: number;
  allowCount: number;
  denyCount: number;
  requiresApprovalCount: number;
  uniqueDeniedSignatures: string[];
};

export type AgentExecutionMode = "direct" | "private_workspace";

export type AgentIsolationMode = "shared_workspace" | "private_workspace";

export type AgentDefinitionModelPolicy = {
  inheritFromParent?: boolean;
  defaultModel?: string;
};

export type AgentDefinition = {
  name: string;
  description: string;
  tools: string[];
  prompt: string;
  team?: boolean;
  executionMode?: AgentExecutionMode;
  isolationMode?: AgentIsolationMode;
  modelPolicy?: AgentDefinitionModelPolicy;
  skillBundle?: string[];
  capabilityProviderBundle?: CapabilityProviderKind[];
};

export type EvidenceBundle = {
  id: string;
  kind:
    | "persona"
    | "workspace_rule"
    | "skill"
    | "file_excerpt"
    | "task_state";
  source: string;
  summary: string;
  content: string;
  visibility: "orchestrator" | "worker" | "all";
};

export type RunEnvelope = {
  runId: string;
  entrypoint: "run" | "repl" | "serve";
  userPrompt: string;
  sessionId?: string;
  workspaceRoot: string;
  modelPolicy: {
    defaultModel: string;
    maxTurns: number;
    maxAgentDepth: number;
  };
  capabilityGrant: CapabilityGrant;
  contextRequest: {
    localResourcePaths: string[];
    requiredSkills: string[];
  };
};

export type ToolResultPayload = {
  text: string;
  artifacts?: ArtifactRef[];
  structuredOutput?: unknown;
};

export type ToolResult = {
  toolCallId: string;
  content: string;
  payload?: ToolResultPayload;
};

export type AgentConfig = {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  apiStyle: "responses" | "chat";
  stream: boolean;
  memoryDir: string;
  skillsDir: string;
  /** 是否启用本地 skills 目录与 Skill 工具（false 时完全关闭该能力；未设置视为启用） */
  skillsEnabled?: boolean;
  workspaceRoot: string;
  worldApiUrl: string;
  maxTurns: number;
  maxSubagentDepth: number;
  agentIntro: string;
};

export type LLMResponse = {
  text: string;
  toolCalls: ToolCall[];
  /** 思考链文本（reasoning_content / <think> 段），不混入正文 */
  reasoning?: string;
};

export type LLMRequest = {
  system: string;
  messages: Message[];
  tools: ToolDefinition[];
  model?: string;
  onTextDelta?: (delta: string) => void;
  /** 思考链增量回调（与正文分离，供上层单独展示/按权限过滤） */
  onReasoningDelta?: (delta: string) => void;
  abortSignal?: AbortSignal;
};
