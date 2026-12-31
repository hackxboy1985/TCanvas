# agents

TypeScript 智能体执行内核：默认是通用型助手与编排器，在需要时再进入研究、审查、创作或实现姿态；支持 Skills、多代理协作与自学习记忆。

## 快速开始

```bash
cd agents
npm install
npm run build
npm link

# 初始化（生成配置、技能模板、记忆目录）
agents init

# 开发模式
npm run dev -- run "你好，先规划一个最小 MVP"

# 监听模式：skills/ 或 src/ 变化自动生效
npm run dev:watch -- run "你好，先规划一个最小 MVP"

# 自动 rebuild dist 并重启（用于调试构建产物）
npm run watch -- run "你好，先规划一个最小 MVP"
```

## 配置

`agents.config.json`：

```json
{
  "apiBaseUrl": "https://right.codes/codex/v1",
  "apiKey": "YOUR_KEY",
  "model": "gpt-5.2",
  "apiStyle": "responses",
  "stream": true,
  "memoryDir": ".agents/memory",
  "skillsDir": "skills",
  "maxTurns": 12,
  "maxSubagentDepth": 2,
  "agentIntro": "你不是单一的 code agent，而是一个通用型智能体助手与编排器..."
}
```

也可通过环境变量覆盖：
- `AGENTS_API_KEY`
- `AGENTS_API_BASE_URL`
- `AGENTS_MODEL`
- `AGENTS_API_STYLE`
- `AGENTS_STREAM=true|false`（HTTP `serve` 模式默认也会尊重它；只有显式传 `--no-stream` 才会强制关闭）
- `AGENTS_REQUEST_TIMEOUT_MS`
- `AGENTS_FETCH_RETRIES`（连接失败重试次数，默认 `1`，建议 `1~2`）
- `AGENTS_DNS_RESULT_ORDER=ipv4first|verbatim`（网络环境 IPv6 不稳定时建议 `ipv4first`）
- `AGENTS_MEMORY_DIR`
- `AGENTS_SKILLS_DIR`
- `AGENTS_SKILLS_ENABLED=false`（完全关闭本地 skills：不扫盘、不注册 Skill 工具、systemPrompt 不输出技能清单；Lens 画布 Agent 用它改由远程工具下发清单）
- `AGENTS_SKILLS_ALLOW`（技能目录名白名单，逗号/空格分隔、支持 `*` 通配；未设置表示不限。用于按部署场景裁剪 Skill 工具说明里的技能清单，例如 lens 画布 Agent 只保留 4 个创作技能（章节连续性/多资产复刻/章节分镜专家/视频提示词与节奏），避免无关技能或依赖不存在工具的技能每轮占用 token 或被误触发）
- `AGENTS_WORLD_API_URL`
- `AGENTS_REDIS_URL`（会话缓存 Redis 地址；未设置时仅使用文件会话）
- `AGENTS_SESSION_CACHE_TTL_SECONDS`（会话缓存 TTL，默认 `600` 秒）
- `AGENTS_SESSION_CACHE_PREFIX`（会话缓存 key 前缀，默认 `agents:chat:session`）
- `AGENTS_PROFILE=general`（通用助手模式：禁用 shell 与本地文件读写工具，默认中文回答）
- `AGENTS_PROFILE=code`（执行增强模式：开放工程工具，但默认人格仍是通用助手，不应把所有任务自动收窄为编码）
- `AGENTS_PENDING_TEAM_WAIT_POLL_MS`（主代理完成前自动轮询未结束子代理的轮询间隔，默认 `500`）
- `AGENTS_PENDING_TEAM_WAIT_TIMEOUT_MS`（每次自动等待子代理的单轮超时，默认 `30000`）
- `AGENTS_PENDING_TEAM_WAIT_DIAGNOSTIC_AFTER_CYCLES`（达到该轮次后在 wait message / trace 中附加超预算诊断，默认 `4`；不会停止等待）
- `AGENTS_SUBAGENT_RUN_BUDGET_MS`（可选；覆盖子代理软 budget，默认继承 `capabilityGrant.budgets.maxWallTimeMs`）
- `AGENTS_SUBAGENT_PROGRESS_PERSIST_MS`（子代理文本进展快照的最小持久化间隔，默认 `2000`）
- `AGENTS_COMPLETION_SELF_CHECK_MAX_RETRIES`（连续 completion gate 阻断时的自修复重试预算，默认 `2`）
- `AGENTS_COMPLETION_SELF_CHECK_MAX_TOTAL_RETRIES`（单请求内 completion 自修复总重试上限，默认 `6`）
- `AGENTS_READ_FILE_BUDGET_PER_PATH`（同一轮内单文件允许的最大有效读取次数，默认 `3`；`read_file` / `read_file_range` 会阻止已覆盖区间的重复读取）

全局配置：
- 默认全局目录为 `~/.agents`，可用 `AGENTS_HOME` 覆盖（Docker 场景建议挂载该目录）
- 可在 `<AGENTS_HOME>/agents.config.json` 或 `<AGENTS_HOME>/.env` 放置配置
- 如果当前目录有 `agents.config.json` 且包含 `apiKey`，会自动缓存到 `<AGENTS_HOME>/agents.config.json`

日志可视化（agents-world）：
- `worldApiUrl` / `AGENTS_WORLD_API_URL` 用于推送日志到 `agents-world` 后端（默认 `http://localhost:8787`）

## 命令

- `agents init`
- `agents run "你的任务"`
- `agents run --session <id> "续写同一会话"`
  - 显式会话自动召回本会话摘要和共享长期笔记，不注入其他会话历史、共享摘要或合并候选。无会话调用与主动全局检索维持原有行为。
- `agents` (默认进入交互式 REPL)
- `agents repl`
- `agents repl --session <id>`（在 TUI 内绑定/恢复指定会话）
- `agents sessions`（列出最近会话，便于恢复）
- `agents resume [id]`（直接恢复指定或最近会话并进入 TUI）
- `agents serve`（启动 HTTP 服务，便于与其他进程通信）
- `agents global-init`（写入 `<AGENTS_HOME>/agents.config.json`）

构建/安装后自动同步：
- `npm run build` 与 `npm install` 会自动把当前 `agents.config.json` 或 `.env` 同步到 `<AGENTS_HOME>/agents.config.json`
- `npm run build` 与 `npm install` 也会同步 `dist/` 与 `skills/` 到 `<AGENTS_HOME>/dist` 和 `<AGENTS_HOME>/skills`
- `agents skill new <name>`

## Skills

在 `skills/<name>/SKILL.md` 内使用 YAML frontmatter 描述技能元信息，正文按需加载。
运行时会递归扫描当前 `workspaceRoot` 下所有名为 `skills` 的目录，聚合其中子目录里的 `SKILL.md` 元数据；同名 skill 以后发现者覆盖先发现者。
除工作区内的 `skills/` 外，运行时仍会额外纳入 `apps/agents-cli/skills`（bundled skills）与 `<AGENTS_HOME>/skills` 中的可用 skill。
每次对话的运行时规则会追加一条实验性约束：当现有 skill 无法满足任务质量要求时，可以新增 skill，但禁止删除、覆盖或修改任何现有 skill。

常用内置技能示例：
- `agents-team`：提供通用多代理协作方法论与角色分工建议
- `long-running-app-harness`：为长跑应用开发任务提供 planner -> contract -> build -> evaluator 协议

## 自学习记忆

- 运行时默认使用分层 memory，而不是单一 `notes.jsonl`：
  - `sessions/<id>.jsonl`：会话原始消息历史
  - `session-rollups/<id>.json|md`：每次 run 后自动生成的会话压缩摘要
  - `memory-candidates/runs/<sessionId>/<timestamp>.json`：stage-1 候选记忆，只记录本轮可复用候选事实
  - `memory-candidates/consolidated.json|md`：stage-2 聚合结果，对重复 run path 做去重合并
  - `memory_summary.md`：自动汇总的紧凑运行时摘要，会在下一次 run 前注入 system prompt
  - `MEMORY.md` / `index.json`：面向人工排查与续跑的详细索引
  - `notes.jsonl`：长期记忆条目（`core` / `episodic` / `semantic` / `procedural` / `vault`）
- `AgentRunner` 会在每次根代理 run 前自动读取 `memory_summary.md`、当前 session rollup、相关 note 命中，以及 stage-2 consolidated candidates，并把压缩后的 `Persisted Memory` 片段注入 system prompt。
- `AgentRunner` 会在每次根代理 run 结束后按顺序刷新：session rollup -> stage-1 candidates -> stage-2 consolidation -> `memory_summary.md` / `MEMORY.md` / `index.json`；子代理默认只读共享记忆，不会自动覆盖根代理 session rollup。
- `memory_search` 不再只查 `notes.jsonl`；现在会联合检索长期 note、session rollup 与 consolidated candidates，并返回分层命中结果（`kind=note|session_rollup|consolidated_candidate`）。
- `memory_save` / `memory_forget` / `memory_reflect_commit` 成功后会自动刷新 summary artifacts，避免工具写入后 prompt 仍然读取旧摘要。
- `TodoWrite`：更新任务清单
- `Skill`：加载技能正文
- `memory_save` / `memory_search` / `memory_forget` / `memory_reflect` / `memory_reflect_commit`：长期记忆与反思审批
- `task_create` / `task_update` / `task_get` / `task_list` / `task_claim`：持久化任务图主控制面
- `exec_command` / `write_stdin` / `exec_list`：会话式终端执行（支持 `session_id` 轮询与持续输出）
- `background_run` / `background_get` / `background_list`：后台任务执行与结果回注

## agents team 模式（多代理）

`code` profile 下默认注册多代理工具，但 runtime 仍默认单代理优先；只有任务复杂且拆分有明确收益时，才应进入 team 模式。`agents-team` 现在是可选方法论 skill，不再承担工具开关职责。

- `spawn_agent` / `send_input` / `resume_agent` / `idle_agent` / `wait` / `close_agent` / `list_agents`
- `agent_workspace_import`
- `mailbox_send` / `mailbox_read`
- `protocol_request` / `protocol_read` / `protocol_respond` / `protocol_get`

`Task` 已不再作为正式多代理主路径；当前推荐编排方式是 `orchestrator + task_* + spawn_agent + mailbox_* + protocol_*`。

并且必须通过 `agent_type` 显式声明角色后才会实际使用。当前内置 team 角色：

- `orchestrator`：规划、拆分、并行调度、汇总
- `worker`：实现边界清晰的代码/执行任务
- `reviewer`：以审查为主，专注风险和缺失验证
- `research`：以取证和资料整理为主
- `writer`：以起草内容或结构化草稿为主
- `editor`：以统一风格、去重、收敛表达为主

`spawn_agent` 额外支持 `fork_context: true`，可把父代理当前上下文直接带给子代理，适合在已经完成一轮事实收集后继续拆分执行。forked history 现在会先做一次净化：只复制父级历史里“assistant tool call 与后续 tool output 已完整闭合”的消息链；当前回合尚未回填输出的 in-flight tool call，以及失配的孤儿 tool output，会在复制前被显式剔除，避免 Responses API 因 `No tool output found for function call ...` 拒绝子代理启动。
`spawn_agent` 还支持 `autonomous: true` 与可选 `task_id`：可在创建时直接认领持久化任务，并在当前工作结束后继续轮询任务板自动认领新任务。若 `task_id` 已被当前父代理自己持有，工具层会自动去掉这次对子代理的重复绑定，避免把同一任务再错误认领给 child；若 `task_id` 已被其他 owner 占用，则非 autonomous helper 会显式跳过这次 task 绑定，并在返回 JSON 里附带 `task_binding.status=skipped_existing_owner` 与 `owner/reason`，避免把整轮 trace 直接打成失败；只有 autonomous agent 仍会在入口原地失败，并明确提示“如只需未绑定 helper，请省略 task_id”，同时不会残留一个 `queued` 的空壳 agent 记录。
`resume_agent` 可重新打开已 `close` 的 agent，供后续继续 `send_input`。
`idle_agent` 可让 team agent 显式声明“当前无活跃执行，进入 idle”；autonomous agent 在没有新任务可认领时也会自动进入 `idle`。
`spawn_agent` 和 `send_input` 都会返回 `submission_id`；`wait` 可同时等待 agents 与 `protocol_request` 生成的 `request_id`，并回收 submission / request 状态。
`status` / `list_agents` / `wait` 返回的 agent 摘要现在包含 `model` 字段，可用于核对子代理是否继承了父代理本轮实际模型。
当主代理在本轮已经 `spawn_agent` / `send_input` / `resume_agent` 过 team agent，且这些子代理仍有真实待处理工作（`pending_tasks > 0`、存在 `active_submission_id`，或仍有 `queued/running` submission）时，runtime 不会等到“准备结束”才补等，而是会在进入下一次 LLM 轮次前持续自动轮询到子代理进入终态；若同一条 assistant 响应里在 team tool 之后还排了别的工具，这些后续工具会被显式标记为 `blocked`，要求下一轮按最新子代理终态重新决策。仅 `status=queued` 但没有任何 pending work / submission 的空壳 agent，不再触发等待。这段自动等待不占用 `maxTurns`，也不计入 completion self-check 重试预算；单轮 wait timeout 只会记一条成功态 `agents_team_runtime_wait` trace，然后继续下一轮 runtime wait。除了“最大轮次”和“child 已超预算”之外，runtime 现在还新增了父代理侧的总等待时长上限 `AGENTS_PENDING_TEAM_WAIT_MAX_TOTAL_MS`（默认 `90000ms`）：它独立于 child 自身的 soft budget，用来避免父代理被固定 30s 轮询拖到数分钟。若等待已达到最大轮次、命中这条总时长上限，或 child 长时间超预算，runtime 会停止继续自动轮询，并把 `stopped=true`、`stopReason`、`overBudgetDiagnostics` 写进一条失败态 `agents_team_runtime_wait` trace，由父代理决定是关闭卡住的 child、只基于已确认事实继续，还是显式向用户报告失败；deterministic completion gate 也会把这条 failed trace 视为运行时失败事实，不再继续自动等待同一批 pending child。对子代理自身，collab runtime 不再用 watchdog 强制 abort；改为把 `capabilityGrant.budgets.maxWallTimeMs`（或 `AGENTS_SUBAGENT_RUN_BUDGET_MS`）视为软 budget。若 child 仍在运行，runtime 会把 `run_elapsed_ms / budget_ms / over_budget_ms / last_progress_*` 写进 submission 状态，并在 wait message / trace 里附带 `overBudgetDiagnostics`，让父代理基于事实分析它为什么超预算，而不是在证据不足时主观归因。
若某个 child 已被 `close_agent` 成功关闭，runtime 现在会把该 child 视为终态，不会再因为持久化状态里暂时残留的 `pending_tasks`、`active_submission_id` 或旧 `running` submission 摘要继续自动等待；若确实仍要继续依赖它，必须显式 `resume_agent` 或重新发起 `wait`。
`mailbox_send` / `mailbox_read` 用于持久化异步协作消息，适合跨重启保留交接信息，而不是依赖父代理短期上下文。
`protocol_*` 用于显式 request/reply 协议：适合需要结构化交付、可追踪响应状态、后续可轮询回收结果的协作场景。
若 `/chat` 上游传入 `allowedSubagentTypes`，`spawn_agent` 会按该白名单做硬拦截；不在允许列表内的 `agent_type` 会显式失败，而不是仅把约束停留在 prompt 里。
`task_claim` 会把任务 owner 与当前 execution lane 一起持久化到任务板；对 worker，lane 默认指向其私有 `agentWorkRoot/repo` staged repo 根。
任务 lane 现在是硬约束而不是提示信息：`task_claim` / autonomous claim 只会认领 lane 为空或与当前 agent lane 一致的任务；lane 不匹配会显式失败，不再允许跨 lane 抢任务。
`background_run` 会在后台执行命令，并在后续 LLM 回合开始前把已完成结果自动注入消息上下文，无需手动轮询才能让模型感知结果。
`exec_command` 会返回一次输出快照；当命令仍在运行时会返回 `session_id`。后续可通过 `write_stdin`（`chars=""`）做空输入轮询，持续拉取输出与完成状态，形成“等待后台终端”的会话化自检流程。
autonomous agent 的轮询间隔与 idle 超时由 `AGENTS_AUTONOMOUS_POLL_MS` 与 `AGENTS_AUTONOMOUS_IDLE_TIMEOUT_MS` 控制；默认分别为 `5000ms` 与 `60000ms`。若持续 idle 超时，agent 会自动 `close`，而不是无限挂起。
team sub-agent 现在会继承父级 capability grant 的工具、读写根和网络预算；runtime 会按角色继续收紧继承边界：所有 child 都会显式移除继续派生子代理的工具（如 `spawn_agent` / `Task`），而非 `orchestrator` child 还会额外移除 `send_input`、`resume_agent`、`wait`、`close_agent`、`list_agents` 与 `agent_workspace_import` 这类团队编排控制工具，只保留 mailbox / protocol 这类受限协作通道。因此 `research` / `writer` / `editor` / `reviewer` / `worker` 不再可能因为继承父 grant 而误拿到 team 调度权。角色 prompt 只表达职责偏好，真实硬边界仍由 grant 和 allowedTools 决定；`write_file` / `edit_file` 与部分 `bash` 文件命令继续按 grant 根路径硬拦截。
team sub-agent 也会继承父代理本轮实际生效的模型；若父级通过 `model` / `modelAlias` / `modelKey` 覆盖了模型，子代理会沿用同一模型继续执行，而不是悄悄回落到默认模型。
`worker` 的默认 `cwd` 会切到私有 `agentWorkRoot/repo` staged repo 根目录，这样默认相对写入就是“待 orchestrator 导入”的仓库文件；共享仓库根会通过 `sharedWorkspaceRoot` 元数据和 shell 环境变量 `AGENTS_SHARED_WORKSPACE_ROOT` 暴露，适合显式只读访问主仓库内容。
shell 还会暴露 `AGENT_WORK_ROOT`（私有工作区根）与 `AGENT_REPO_STAGING_ROOT`（待导入 repo staged 根）；非 repo 交接物应写在 `agentWorkRoot`，待导入的仓库文件应写在 `agentWorkRoot/repo`。
agent 完成后会在私有工作区写出 `artifacts.json` 与 `handoff.json`，并通过 `status/list_agents/wait` 返回 `artifact_count`、`recent_artifacts` 与 `handoff_file_count` 摘要，方便 orchestrator 回收交付物。
`agent_workspace_import` 仅允许针对 `worker` agent 使用，且只会导入 `agentWorkRoot/repo` 下的普通文件；`.agents`、`.git` 等保留路径不会进入 handoff 清单。`mode` 必须显式为 `dry_run` 或 `apply`，不会再静默降级。
`dry_run` 现在会返回每个文件的 `import_decision`（`create` / `unchanged` / `conflict`）以及汇总 summary，供 orchestrator 先审计再落地。
`agent_workspace_import` 现在还会返回 `audit`：包括 agent 身份、workspace lane、claimed task id/subject/owner/lane，方便把 staged handoff 与任务板责任链对齐。
`apply` 默认使用 `conflict_policy=fail`：只要目标文件内容与 staged 文件不同，就会显式失败而不是偷偷覆盖；只有显式传入 `conflict_policy=overwrite` 才允许覆盖冲突文件。

内置 team Skill：
- `agents-team`：通用多代理协作方法论
- `long-running-app-harness`：长跑应用构建协议，强调 spec、contract、skeptical evaluator 与 import gate

## Runtime 架构（当前）

当前版本已经从“CLI 入口直接装配一切”切到 `runtime + surfaces + core` 的分层：

- `src/runtime/runtime.ts`：`AssistantRuntime` 门面。负责装配 runner、tool registry、memory/tasks/team/background services，并向 CLI / TUI / HTTP 暴露统一的 `toolContextMeta`、session store 与 shutdown 能力。
- `src/runtime/channel.ts`：渠道描述层。统一声明当前 run 来自 `tui` / `http` / `shell` 等哪种 channel、交互传输方式（interactive / request_response / stream）、以及关联的 session/user/surface 元信息；同时会导出共享的 channel policy（如 `compact` vs `balanced` 响应风格、sessionMode、eventMode），并把这些事实注入 runner 的 `toolContextMeta.runtimeChannel/runtimeChannelPolicy`，避免不同 surface 再各自私藏渠道语义或各自补 prompt。
- `src/runtime/events.ts`：共享 runtime event schema；surface 不应再各自发明一套 run/text/tool/turn 生命周期事件。当前已包含 `run.started`、`tool.started`、`text.delta`、`reasoning.delta`、`todo.updated`、`tool.completed`、`turn.completed`、`run.completed`、`run.failed`。`reasoning.delta` 承载与正文分离的思考链增量（来自 `delta.reasoning_content` 或 `content` 内 `<think>…</think>` 段），不参与正文拼接。
- `src/runtime/profile.ts` / `src/runtime/session.ts` / `src/runtime/skills.ts`：把 profile 决策、session 定位、skills 发现从命令入口剥离出来，避免 `index.ts` 再次膨胀成系统总控。
- `src/surfaces/cli/*`：CLI surface，只负责 stdin / stdout 与工具输出预览。
- `src/surfaces/tui/*`：TUI / REPL surface，只负责交互输入、转录展示、斜杠命令和 run 可视化，不再直接承担 runtime 装配。
- `src/server/http-server.ts`：HTTP surface，继续使用同一套 `AssistantRuntime` 产出的 runner、system override 与 tool context。流式 SSE 事件不再直接绑定原始 runner 回调，而是先接收 runtime event，再投影为 `thread/item/content/reasoning/tool/todo/result/done` 等 HTTP 事件；`reasoning` 与 `content` 分离发送，由上游 bridge 决定是否透传（如 lens 桥只对管理员用户转发）。
- `src/core/agent-loop.ts`：主执行内核，负责 LLM turn、tool batching、planning gate 与 team runtime 协调。
- `src/core/session/session-engine.ts`：托管 message stack、runtime meta、tool runtime state，以及运行中的 system/message 更新。
- `src/core/context-pipeline.ts`：组装 persona、workspace rules、memory、runtime diagnostics、generation contract、canvas capability、request scope，并输出 `contextDiagnostics`。
- `src/core/capability-plane.ts` / `src/core/capability-resolver.ts` / `src/core/policy-engine.ts`：分别负责 capability 汇总、grant 解析、工具裁决。
- `src/core/finish-policy.ts`：统一处理 run 结束时的 hook 上报、root memory sync 与错误上报。

当前目标不是复制 `claude-code-main` 的整套平台复杂度，而是先把 `agents-cli` 稳定成一个“共享内核 + 多入口 surface”的助手 runtime。后续新增 TUI overlay、外部 SDK 或 bridge 行为，应优先挂到 `AssistantRuntime` 与 `surfaces/*`，而不是把装配逻辑重新塞回 CLI 入口。

## TUI 体验（当前）

- TUI 现在采用终端原生 scrollback 模式，不再维护一个本地分页 transcript viewport。用户消息、assistant 回复、tool 摘要和 system note 会直接打印进终端历史，滚动行为交给终端本身处理。
- composer 仍然保留在当前输入区，负责多行编辑、斜杠补全、session picker 与运行态 status；运行中状态默认收敛在底部 footer，而不是额外插入大块固定状态面板；历史回复不再被截进固定面板里。
- 当上一条消息仍在运行时，composer 不会锁死；你可以继续输入并按 `Enter` 发送，后续消息会进入本地队列并在当前 run 完成后按顺序消费，不会因为运行中状态而丢失。
- TUI 现在会通过共享 channel contract 把“交互式终端默认短答优先”注入 runner：简单问答默认 1 段或少量要点，不应为了显得完整而重复同一结论；若受权限/路径/输入阻塞，优先短路说明缺口和下一步，而不是顺手附送长篇泛化方案。
- `run.started` / `tool.started` / `todo.updated` / `tool.completed` / `turn.completed` / `run.completed` / `run.failed` 这类 runtime 事件仍会进入 TUI 运行时状态，并以 system/tool/status 转录项打印到 scrollback，而不再依赖顶部固定 timeline 面板。
- `/sessions` 不再只是打印文本列表；现在会打开内置 `session picker`，可用上下键切换，按 `Enter` 直接恢复，按 `Esc` 关闭。
- `/resume` 现在支持两种形式：
  - `/resume`：直接打开 session picker
  - `/resume <id>`：按会话 key 恢复
  - `/resume <number>`：按最近会话列表序号恢复

## 注意

- 当前版本支持流式与非流式；若服务端返回 SSE，将自动解析。
- 当 `/chat` 上游 LLM 请求直接失败（例如 502/504、网关超时、fetch timeout）时，HTTP server 现在会把标准化 `code/details` 一并写入错误响应；其中 `details.requestSummary` 至少包含本次真实上游 LLM 调用的 `apiStyle/model/systemChars/approxPayloadChars`，以及 user/assistant/tool history 的字符占比和最大 tool 输出块大小，便于区分“请求过大”与“上游生成过慢/网关超时”。
- `system` prompt 在 `/v1/responses` 可用，默认启用。
- 当某一轮模型不再继续发 tool call 时，运行时会先执行一次 completion gate / final self-check，再决定是否允许结束。
- 若 `/chat` 的 completion gate 判定 `allowFinish=false`，runtime 不会只把这次阻断写进 trace 就结束；它会在同一 HTTP 请求内追加一个内部 `<runtime_completion_self_check>` 提示，把 `failureReason`、`rationale`、`missingCriteria`、`requiredActions` 与 planning 状态事实回灌给主代理继续修正。
- 内部 completion self-check steer 以 `ephemeral` user message 注入：模型可见，但不会写入 JSONL 会话历史或 Redis session 缓存；最终 trace 仅保留 `completion.retryCount` 与 `completion.recoveredAfterRetry` 这类运行时摘要。
- completion self-check 的重试预算按“连续 finish 失败”计算；只有 blocked 状态的关键证据真正前进时，连续预算才会归零。单纯重复 `flow_get`、`books_list`、`pipeline_runs_list` 这类读操作，或做了无效探测但没有补齐 checklist / 前置资产，不再被当作有效纠偏。
- 若上游远程工具同时提供“读已持久化状态”和“写回状态”两类接口，运行时应优先通过只读工具取证；不要拿写接口做存在性探测，否则这类无效调用不会被视为 blocked state 前进。
- completion self-check 还有独立的单请求总重试上限；若连续预算或总预算任一耗尽后仍未满足完成态，runtime 会保留 blocked completion 事实并显式结束，而不是继续输出伪完成态。
- `read_file` / `read_file_range` 现在会记录同一轮内每个文件已读取的覆盖窗口；若模型重复读取已覆盖区间，或对同一文件的探索超过预算，会直接显式失败，强制收敛而不是继续空转。
- final self-check 看到的工具证据不再只是一行 `toolName [status]` 摘要；现在会附带关键参数与输出预览，例如 `Skill.skill`、`spawn_agent.agent_type/promptPreview`、`wait/list_agents` 中的子代理终态与 submission prompt/result 预览，避免因摘要过弱而误判“缺少已执行证据”。
- 对图片、视频、关键帧等生成任务，final self-check 默认核对的是提示词约束、执行动作、真实产物交付与落点；除非用户明确要求审核/验收/比较，否则不会把结果级视觉审图当成默认完成前置。
- 若 `/chat` 请求显式设置 `requireAgentsTeamExecution=true`，则 completion gate 会在允许结束前额外核对本轮 trace 中是否已有真实 `agents-team` 执行证据；没有 `spawn_agent` / `send_input` / `resume_agent` / `mailbox_*` / `protocol_*` / `agent_workspace_import` 等成功记录时，运行时会强制续跑，禁止单代理直接结束。
- 若本轮已经成功拉起 team agent，且这些子代理仍有真实待处理 submission / pending work，runtime 会在继续下一次 LLM 轮次前先自动等待它们完成，再把最新状态回灌给主代理；若同一轮里 team tool 后面还有其他工具调用，这些调用不会继续落地，而会被显式标成 `blocked`。`queued` 但无 pending task、无 active submission、无未完成 submission 的空壳 agent 不会再触发等待。这段等待走独立 runtime 预算，不消耗生成轮次或 self-check 重试次数。

## HTTP 服务（进程通信）

### Lens 后台模型尝试（内部 HTTP）

同一 agents-cli 实例（同一端口）同时处理画布对话、旧后台与新长任务，不是互斥进程。启动用 `--token`（chatToken，对应 `lens.canvas-agent.internal-token`）和 `AGENTS_API_BASE_URL`（Lens 根地址加 `/api/canvas/agent/llm/v1`，不含 `/chat/completions`）；`AGENTS_API_KEY` 由镜像默认复用同一 internal token。原生 `serve --token` 未设 `AGENTS_API_KEY` 时，只有 apiBaseUrl 是该 Lens 代理基址才复用 `--token`，绝不发给其他地址。模型数据源由 Lens「提示词设置 → 画布配置」管理。

双方按用途派生 `HMAC-SHA256(key=UTF8(chatToken), message=UTF8("lens-background-v1:" + purpose))`，取小写十六进制字符串。`service` 用于提交、查询和取消的 Bearer，`callback` 用于工具及会话事件回调的 Bearer，`grant` 用作模板工具授权签名密钥。三者不可互换，不直接使用聊天令牌或 `scope-secret`。 新长任务另按 `HMAC-SHA256(key=UTF8(trim(chatToken)), message=UTF8("lens-background-long-v1:service" | "lens-background-long-v1:callback"))` 派生自己的双向凭据（见下文），不复用旧后台凭据。

旧的 `lens.background-agent.*` 和 `AGENTS_BACKGROUND_*` 服务、模型、工具配置不再作为回退；回执存储、有效期及检查点配置仍有效。

模型请求发往代理基址下的 `/chat/completions`，工具与事件回调使用同一 Lens 根地址下的 `/api/lens/background-agent/tools/execute` 和 `/api/lens/background-agent/session/events`。

与聊天共用 Agent Loop，但每次尝试新建内存上下文，不读取聊天会话、工作区、技能目录、记忆或通用本地工具注册表。首轮仅发送冻结的 Skill 规则作为 system、序列化 input 作为 user；后续仅加入本次模型调用与工具结果。每轮请求 `stream:true` 和 `stream_options.include_usage`，复用普通会话 SSE 解析器；网关直接返回 JSON 时仅解析该响应，禁止存储、重定向、自动重试或模型回退。流式调用按索引拼接参数，必须有终止原因，读取至 `[DONE]` 或正常 EOF 以保留尾帧用量；断流不派发，截断仅保留用量。

- 所有请求使用 `Authorization: Bearer <服务令牌>`。`POST /internal/background/runs` 参数为 JSON 对象，必填字段为 attemptId、claimVersion（正安全整数）、scope（不含空格的可见 ASCII，1–256 字符）、skill（带 @v正整数）、rules（最多 16000 字符）、packageDigest（技能全名、换行、规则拼接的 UTF-8 SHA-256 小写十六进制）、input（对象）、model、maxTokens（1–32768）、deadlineAt（UTC ISO 时间，Z 结尾，未来 2400 秒内）。尝试号为 1–160 位英数字或 . _ : -，不能是单点或双点。受理返回 202 RUNNING，同标识同内容返回 200 既有回执，内容变化返回 409。
- remoteTools 为工具名数组（无工具传空数组，最多 32 个远程工具，另可追加 1 个已签名的本地待办，不可重复），maxTurns 为 1–64 的整数（有工具默认 8，无工具默认 1）。maxTokens 是每轮上限，deadlineAt 覆盖整个尝试。至多执行 128 次工具，最后一轮不再派发。整批调用先核对名称、调用号和对象参数，再串行执行。任务不得传入回调地址、令牌、未签名的工具定义或历史。
- 仅显式传入 `sessionId`（UUID）才启用后台会话事件；使用与工具回调相同的 `callback` Bearer 凭证，向会话事件端点 并依次 POST `{attemptId,claimVersion,scope,skill,packageDigest,sessionId,events:[{id,at,role,content,callId?,tool?}]}`。接收方需验证尝试与会话归属，按尝试和事件 id 去重，成功返回 HTTP 2xx。失败停止执行并返回 UNKNOWN 及 SESSION_HTTP_状态码 或 SESSION_TRANSPORT，不重试。
- id 按角色与序号生成（如 model:1），at 是毫秒时间戳。model 记录请求开始，progress 按实际 SSE 增量每轮最多每 2 秒一次（id 为 `progress:轮号:序号`），只显示“已接收 N 个字符”或“正在接收工具参数”，不包含推理、正文片段或参数片段；assistant 仅记录公开正文，call 记录 JSON 参数，tool 记录开始，result 记录历史投影，error 仅记录安全错误码。工具相关事件带 callId 和工具原名。内容上限 16000 字符，超长参数改记截断标识与长度，不改变实际调用。规则和用户输入由 Java 单独记录。maxTokens 可传 16384。
- 每次提交都要提供 `remoteTools`、`toolGrant` 和 `toolSignature`，无工具时也须签名，工具名与定义数组均为空数组。
- `toolGrant` 是工具定义 JSON 数组的 UTF-8 字节经无填充 Base64URL 编码后的字符串。每个远程项必含 name、description、parameters，可附加 historyPolicy（full 或 placeholder）和 historyPlaceholder（占位正文），这两个字段不下发给模型；名称与 remoteTools 逐项同序一致。按 `attemptId、claimVersion、scope、skill、packageDigest、deadlineAt、toolGrant` 的顺序取值（版本号用十进制，时间和授权串保留原文），用单个 LF（`\n`）连接，末尾不加换行。使用 派生的 `grant` 小写十六进制字符串的 UTF-8 字节（不解码为二进制）对上述 UTF-8 文本计算 HMAC-SHA256，将 64 位小写十六进制结果写入 `toolSignature`。
- 仅模板模式允许在已签名的 `toolGrant` 末尾追加严格的 `{"name":"TodoWrite","sourceType":"LOCAL"}`，同时 `remoteTools` 末项必须为 `TodoWrite`。远程定义不得使用该保留名称。定义和执行均来自内置 `createTodoTool`，每次尝试独享 `TodoManager`，不调用远程执行端点、不开放其他本地工具。启用会话时沿用 `call`、`tool`、`result` 事件；启用加密检查点后，清单和已完成结果随安全检查点恢复，不重放已完成调用。
- 远程工具接收 POST JSON：toolName、providerKind=remote、args、toolCallId 和独立的 attemptId、scope、claimVersion、skill、packageDigest。服务端必须验证凭证、查询原任务并校验租约、资源权限及参数，不能信任模型参数中的身份；写入操作须独立幂等。返回 HTTP 2xx 和 JSON 对象（content 为非空字符串）。不跟随重定向。回调后失联或失败按 UNKNOWN 核实，取消不代表业务回滚。
- 工具模式回执 turnUsage 按轮保存供应商用量（缺失为 null，每轮最多 8 KiB）；envelope.usage 仅为最后一轮，不要重复计费。模型和工具响应累计按重新编码的 JSON 限制为 4 MiB。
- `GET /internal/background/runs/{attemptId}` 轮询或 `POST /internal/background/runs/{attemptId}/cancel` 中止，均另需 `X-Run-Scope`。未授权 401，句柄不存在或作用域不符 404。取消只中断本地调用，不能证明供应商零消耗，终态不可改写。
- 回执含 attemptId、claimVersion、skill、packageDigest、status（RUNNING / SUCCESS / FAILED / CANCELLED / UNKNOWN），可含 errorCode 和 envelope。正常完成返回 OpenAI Chat Completions 响应与供应商原始用量；截断或结构错误不采纳内容。缺用量按未知核对。超时或失联不得当作未执行。
- 单请求上限 640 KiB，每次上游响应与含身份、用量的最终回执各限 1 MiB，最终回执超限时返回 UNKNOWN / RESPONSE_LIMIT。关闭 HTTP 服务时停止接单，中止并等待在途任务，未完成尝试按 UNKNOWN 核实。最多 8 个并发、128 条进程内回执，满载返回 429。终态默认保留 15 分钟。业务持久记录和计费去重由调用端负责，句柄丢失不能重发原尝试。

#### 后台回执持久化

- 多实例优先使用现有 AGENTS_REDIS_URL，其次 REDIS_URL，使用相同的 Redis 主写端点、数据库、AGENTS_BACKGROUND_RECEIPT_PREFIX（默认 agents:background:v1）和密钥。普通 redis / rediss 单端点客户端，并非直接连接 Redis Cluster 分片。使用独立命名空间和连接，不与会话混存。Redis 不可用时拒绝受理，不切换到本地库。
- 终态 TTL 由 AGENTS_BACKGROUND_RECEIPT_TTL_SECONDS 配置（默认 900，范围 1–86400），运行中保留到截止时间加 TTL。Redis 自动过期，Lua 原子占位与终态裁决。租约 15 秒，每 4 秒续租，5 秒扫描；跨节点可查、可取消。已发出操作不能保证撤销。需要自动续推时所有实例配置相同的检查点密钥。Redis 应有足够容量、避免提前淘汰，故障数据丢失不能据此重投。编译后用 node scripts/verify-background-redis.mjs 验收，脚本只启动独立测试 Redis。
- 没有 Redis 配置才使用 SQLite。镜像默认给出下列路径；非容器启动若两种地址均未配置且无检查点密钥，使用临时内存。

使用 agents-cli 镜像（Dockerfile.agents-cli，Node 22），复用已有 /data 挂载。启用回执或检查点时，serve 强制使用 general 并禁用本地技能，不注册 Shell、文件、终端、子代理等代码工具，聊天请求不得开启本地特权或传入本地资源路径。共享聊天配置有效且使用 `AGENTS_REDIS_URL` 保存后台回执时同样触发隔离；仅配置聊天模型或普通聊天会话缓存不会触发。此前依赖本地代码工具的用户应分开部署实例。此限制不替代宿主机权限和挂载隔离。运行 node scripts/verify-background-private.mjs 可检查实际 serve 工具列表。

- 启动前设置 `AGENTS_BACKGROUND_RECEIPT_DB=/data/agents-private/receipts.sqlite`，需支持 node:sqlite 的 Node（本机验证 22.22.3）。仅使用专用、受信、可写的本机持久目录，文件权限 0600；容器需挂载同一持久卷。配置非法或数据库不可用时拒绝受理，不降级。不要把文件放入可被聊天工具读取的工作区。最终模型输出可能含敏感业务数据，应使用加密卷、限制备份，过期记录按访问清理，不等于安全擦除。
- 返回 202 前原子占位；记录作用域哈希、请求指纹、状态、已知用量和结果，不单独记录请求正文、规则和工具调用参数。重启后在有效期内按原 attemptId 与 X-Run-Scope 查询。同标识同请求取原回执，内容变化返回 409。仅开启回执、不启用检查点时，进程退出或越过截止时间的未决记录转 UNKNOWN，不重复请求模型或工具。
- SQLite 仅同机同 PID 命名空间可共享。其他进程可查但不能取消活跃任务（409 NOT_EXECUTOR）。无法确认进程退出时等待原截止时间。不得用同一路径跨主机或独立容器并发共享。签名/服务鉴权等配置须保持有效。
- 编译后运行 `node scripts/verify-background-restart.mjs` 测试实际进程强制退出后的恢复与防重放。

#### 后台断点续推（可选）

- 在回执库配置基础上设置 AGENTS_BACKGROUND_CHECKPOINT_KEY，使用独立稳定的 64 位十六进制随机密钥（例如首次用 openssl rand -hex 32 生成，由密钥管理服务注入；不要每次启动重新生成）。仅运行时额外保存 AES-256-GCM 加密的本次输入、规则、消息、待调用工具、预算。密钥不入库。终态替换检查点，最终回执本身仍须使用受保护的卷。
- 启动时自动扫描，后续每 5 秒补查。只续推尚未发出请求的安全检查点；在途模型失联记 UNKNOWN / MODEL_OUTCOME_UNKNOWN，不重发，用量未知记 null。原截止时间、已完成轮数和工具次数保留。不会自动重放已发出的工具；已持久化的工具结果直接回注，工具调用仍在途则 UNKNOWN。授权或端点变化、超时均停止。错误密钥不能解密，不会重跑，需在时限内恢复原密钥。
- 使用 node scripts/verify-background-resume.mjs 验证工具完成后第二轮模型和工具在途强杀后均不重放。

本机验收：编译后运行 `node scripts/verify-background-isolation.mjs`。使用真实 HTTP 服务、AgentRunner 和本机工具，模型为协议替身。让聊天会话号与后台尝试号相同，两个并发后台任务复用工具名和调用号，逐轮核对模型消息、授权回调与聊天历史隔离。

### 常规 HTTP 调用

用于让任意本地或局域网内进程通过 HTTP 调用 agents 进程。

```bash
# 在 apps/agents 目录（或使用 pnpm filter）启动
pnpm --filter agents dev -- serve --port 8799

# 然后在调用方配置
# AGENTS_BRIDGE_BASE_URL="http://127.0.0.1:8799"
```

是否对上游 LLM 使用流式请求，默认由 `apps/agents-cli/agents.config.json`、`~/.agents/agents.config.json` 或 `AGENTS_STREAM` 决定；只有显式传 `--no-stream` 时，`serve` 才会强制关闭流式。

服务端点：

- `POST /chat`：执行一次 agent run
- `GET /health`：健康检查
- `GET /collab/status`：读取当前 team agents/submissions 运行态
- `GET /collab/status?ids=<agentId1>,<agentId2>`：只读取指定 agents 的运行态
- `GET /sessions?userId=<userId>&limit=20`：读取指定用户的历史会话摘要（按 userId 目录隔离；sessionId 含上游命名空间，返回 preview/updatedAt/messageCount）
- `GET /sessions/{sessionId}/messages?userId=<userId>`：读取指定用户某个会话的历史消息（优先 Redis 会话缓存，未命中读 JSONL；只返回 user/assistant，不含 ephemeral）

`POST /chat` 现在还支持上游按请求注入远程业务工具：

- `remoteTools`: 当前会话可见的工具定义数组（name / description / parameters）
- `remoteToolConfig`: 远程执行配置（例如 `endpoint`、鉴权信息、默认 project/flow/node 作用域）
- `allowedSubagentTypes`: 限制本轮 `spawn_agent` 可使用的 team 角色白名单
- `requireAgentsTeamExecution`: 要求本轮结束前先产生真实 team tool 执行证据

`agents-cli` 只负责把这些远程工具暴露给模型并在调用时回调执行；业务工具定义与真实执行逻辑应收口在上游服务，而不是内置到 `agents-cli` 本体。

会话持久化（`/chat` 的 `sessionId`）：同一 `(userId, sessionId)` 的对话历史会写入 `memoryDir/users/<userId>/sessions/<safeKey>.jsonl` 与 Redis（`AGENTS_SESSION_CACHE_PREFIX`，默认 TTL 600s），下次同 key 请求自动加载并在本轮作为历史消息使用；`/sessions` 从该用户目录的 `_index.json` + JSONL 读取摘要，供上游恢复历史对话。

Checklist/todo 对齐能力（与 codex-main thread item 语义保持一致方向）：
- 当本轮调用 `TodoWrite` 成功时，`/chat` 流式事件会额外发送 `event: todo_list`，包含结构化 `items[]`、`totalCount`、`completedCount`、`inProgressCount`。
- 思考链与正文分离：chat.completions 流里的 `delta.reasoning_content`、以及 `content` 中的 `<think>…</think>` 段会通过 `event: reasoning`（`{delta}`）单独发送，不混入 `event: content`/最终正文；最终正文与 `result.trace` 均不含思考链。
- 若 `/chat` 在流式过程中失败，`event: error` 现在除了 `message` 之外，还会在可用时携带 `code/details`；bridge 或上游可以直接消费 `details.requestSummary` 查看最后一次真实 LLM 请求摘要，而不必再只靠服务端控制台日志排查。
- 非流式与流式最终 `result.trace` 中会附带 `todoList` 快照，便于上游 bridge/UI 做门禁与可视化。

提示：若要使用仓库内置 skills，可在启动 agents 进程时设置：

- `AGENTS_SKILLS_DIR=skills`（默认值；当通过 `pnpm --filter agents ...` 启动时会在 `apps/agents-cli` 目录运行）
- 新版运行时会聚合当前工作区内所有 `skills/`、`<AGENTS_HOME>/skills` 与“可执行文件同级 skills”，全局安装和 Docker 启动无需手动拷贝 skills。

## Docker 启动建议

- 建议设置并持久化：`AGENTS_HOME=/data/.agents`
- 挂载卷：`-v agents_home:/data/.agents`
- 首次镜像内构建后，`dist` 与 `skills` 会自动同步到该目录；后续容器重启可直接使用。

## 会话续写（跨多次运行保持上下文）

默认情况下，每次 `agents run` 都会从空上下文开始；要让多次运行共享同一段对话历史，请提供稳定的 session key：

- CLI：`agents run --session <id> "..."`（同一 `<id>` 会复用历史消息）
- TUI：`agents repl --session <id>`，或在 REPL 内使用 `/new [id]`、`/resume <id>`、`/sessions`
- 环境变量：`AGENTS_TASK_ID=<id>`（`agents-world` 后端启动进程时会自动设置）

会话历史保存为 JSONL：`<memoryDir>/sessions/<id>.jsonl`（默认 `.agents/memory/sessions`）。
同目录会维护一个 `_index.json`，用于把原始 session key 映射回可列出的最近会话摘要，因此 `agents sessions` 和 TUI `/sessions` 会显示原始 key、更新时间、消息数与最近预览。

同一 memory root 下还会自动生成：

- `session-rollups/<id>.json|md`
- `memory-candidates/runs/<sessionId>/<timestamp>.json`
- `memory-candidates/consolidated.json|md`
- `memory_summary.md`
- `MEMORY.md`
- `index.json`

如果设置了 `AGENTS_REPO_PATH`，会优先把会话写到该 repo 根目录下（而不是当前工作目录），避免 worktree/临时目录变化导致“同一任务看起来没记忆”。

HTTP `/chat` 模式下，memory 默认按 `userId` 隔离到 `<memoryDir>/users/<userId>/...`；`memory_*` tools 与自动 summary/rollup 都会使用该 user-scoped root，避免跨用户串记忆。运行时为了 completion 自修复而注入的内部 `ephemeral` 提示不会进入这套持久化历史。

## 原生长任务 HTTP 路由（同实例，Lens 默认开启）

**CLI 自带服务监控（只读）**

- 在运行原生长任务的 CLI 实例上配置独立 `AGENTS_ADMIN_PASSWORD` 后重启。同端口 `/admin/` 和 `GET /admin/api/snapshot` 均使用 HTTP Basic，用户名 `admin`。未配、空白或复用受保护凭据时入口关闭，长任务服务仍采集心跳。仅通过可信内网 HTTPS 访问；代理保留同源路径和 `Authorization`，禁止缓存。
- 快照返回 `{sampledAt, partial, stages, instances}`。可用 `AGENTS_INSTANCE_NAME`、`AGENTS_CLI_VERSION` 标识进程。`active/capacity` 为本进程占槽数与 `batch` 上限；模型、工具只计实际在途请求。共享阶段分布含尚未到期的等待项，不按实例累加。心跳每 5 秒一次，超过 15 秒标离线，60 秒后不再展示。`partial` 表示采样不完整，`truncated` 表示任务明细不全；Redis 不可用时仅看本机，`stages=null` 不是空队列。

**长整数透传**：CLI 仅对工具 schema 顶层 `anyOf` 同时允许安全正整数和十进制字符串的字段，将超出安全范围的正整数按原始十进制字面量转成字符串；无法取得准确原文时走参数纠错，不从舍入值反推。模型历史、调用事件、操作号和派发共用同一份参数，不按字段名判断业务，不改 `FAIL` 门禁。

**决策说明透传**：`FAIL` 必须自带顶层非空字符串 `errMsg`，校验时忽略首尾空白，CLI 在原文前标注 `Agent:`，不裁剪正文。框架生成的说明以 `CLI:` 开头；复核耗尽时优先用同一步的有效 Agent 说明，跨步骤引用的旧说明单独标注来源。Java 原样保存和展示，补发不重复添加前缀。缺说明与失败证据不合格共用本轮最多 3 次复核，不因缺说明禁用工具，也不将说明视为业务证据。`WAIT`、`COMPLETE` 不要求该字段。没有有效失败说明时，CLI 据实记录复核阶段、模型请求与操作情况；通信异常、超时等框架停止使用实际错误和可核实的执行位置，不为补说明再请求模型。

只接受 `reasonCode=USER_CANCEL` 的取消命令；缺失、类型错误或未知来源均返回 `400 INVALID_CANCEL`，不写取消占位、不改变任务状态。取消终态写 `CLI:用户取消`。取消仍为 `CANCELLED`，`errorCode` 为 `null`。整单截止写 `CLI:已到任务截止时间，系统停止执行`，保留实际阶段以及核账专用错误码。

**Lens 计量模型（未发布）**：CLI 仍按目录主模型发起请求。Lens 选择实际模型并原样转发上游成功响应正文；CLI 不比较响应与目录中的模型名，仍严格校验 `usage`。CLI 不原样重发被拒绝的模型请求。

先部署新版 `agents-cli` 镜像，再发布 Java 计量代理。旧镜像的 `fetch` 默认只等 300 秒响应头，可能在最后一个候选源返回前中断请求。新版调整模型请求的传输方式，CLI 单次请求的显式总时限（`timeoutMs`，默认 600 秒）不变。

主槽必须有效且请求模型须与主槽一致。Lens 只对显式配置的有效主备去重排序，同轮优先沿用仍在候选中的上次成功源。选源使用可配置的健康度窗口（默认 2 分钟），不是状态条展示的近 30 分钟。成功率 ≥60% 或无样本的源按权重降序，同权保持配置顺序；低于 60% 的源按配置顺序后置。

Java 每次成功返回 `X-Long-Task-Route`（64 位小写十六进制指纹，不含凭据）。CLI 仅在同轮后续模型请求回传；该头不能绕过主槽校验，也不跨轮保存。普通聊天不变。

仅建连 I/O 失败、等待响应头或读取正文超时、上游返回 HTTP 401、403、404、429、5xx，或 HTTP 400 明确表明模型或工具协议不兼容时才切换。普通参数错误和未知 400 不切换。代理仅记录脱敏分类，不记录上游错误原文。Java 计量代理为非流式后台长任务的每个源独立计时（`LENS_LONG_TASK_SOURCE_TIMEOUT_MS`，默认 `120000` 毫秒），完整缓冲成功响应后才交给 CLI。超时切源可能重复计费；请求发出后非超时断连、正文截断或超限不重发。

### 计量模型拒绝后的同轮决策（未发布）

- 上游 400 仅接受代理 HTTP 502 中 `error.type=canvas_agent_llm_proxy_error`、数字 `error.upstreamStatus=400` 及 `error.reasonCode` 为 `CONTEXT_LENGTH_EXCEEDED`、`TOKEN_LIMIT`、`INVALID_REQUEST`、`UNKNOWN_ERROR`、`UNREADABLE_ERROR_BODY` 的结构。可选 `error.param` 必须精确匹配 `model`、`messages`、`tools`、`tool_call_id`、`reasoning_content`、`max_tokens`、`temperature`、`top_p`、`stream`。不从错误文案推断，不回传原文。其他非 2xx 记录脱敏诊断，不可重试或重试耗尽时报 `MODEL_UNAVAILABLE`，不触发下述只读工具查询重试。

- 模型通信重试仅重发本次 LLM 请求，不重跑工具。普通 HTTP 408、429、5xx、可识别的临时连接异常、单次超时或响应流异常中断，在同一轮与模型纠偏共享最多 3 次额外请求，并受整单截止、取消及总纠偏额度限制。每次尝试有独立请求号和模型事件。明确的结构化上游 400 仍按原决策协议处理，不叠加通信重试。
- 以最后一次上游拒绝为准，即使此前切过源。策略、鉴权、额度和可切源错误耗尽不进入回灌。对 `INVALID_REQUEST`、`TOKEN_LIMIT`、`UNKNOWN_ERROR`、`UNREADABLE_ERROR_BODY`，只在原 `messages` 末尾追加仅含 `modelError` 的临时 user 消息，原消息、画布、工具调用、回执、工具定义和当前权限不变。在原恢复次数和总预算内，即使连续收到相同错误且没有新操作，也逐次追加，不因此提前停止。
- 成功响应通过信封和 `usage` 校验后，若 `choice.finish_reason` 为 `stop` 或 `tool_calls`，且 `choice.message.refusal` 为去除首尾空白后非空的字符串，CLI 在解析工具或业务决策之前丢弃该响应的正文和全部工具调用，不派发任何操作，不泄露拒绝原文。每次只在原消息末尾追加 `{"modelError":{"reasonCode":"MODEL_REFUSAL"}}`，不标上游 400。
- `finish_reason=content_filter` 强制拦截，即使同时返回工具调用也不能执行或回灌；`length` 仍按截断处理。空白或非字符串的 `refusal`（不含 `null`）报 `INVALID_COMPLETION`，不触发拒绝纠偏，信封、计量及格式异常仍按原协议报错。Agent 必须遵守拒绝，在原授权范围内自主决定下一步。CLI 不得要求绕过拒绝，也不替 Agent 生成 `WAIT`、`FAIL` 或 `COMPLETE`。
- 只有代理返回 `CONTEXT_LENGTH_EXCEEDED`（上游结构化 `code` 或 `type` 明确为 `context_length_exceeded`，代理 `error.param` 缺省或为 `messages`），或本地实际请求字节数超过 `maxInputBytes` 时才压缩。若旧代理同时给出 `CONTEXT_LENGTH_EXCEEDED` 和白名单内其他参数（如 `max_tokens`、`temperature`），仍只追加脱敏事实，不据此压缩。仅本地超限时使用 `modelError.reasonCode=MODEL_INPUT_LIMIT`；若追加上游 400 或 `MODEL_REFUSAL` 事实后又超出本地上限，保留原 `modelError` 并另附 `localError.reasonCode=MODEL_INPUT_LIMIT`。
- 优先只省略 `continuation.flow`，保留其余消息和工具。没有快照、这样做不能减小请求或仍超限时，才改用原 system 规则和任务、进度、操作摘要，从最近一批开始保留完整的工具调用与回执，遇到放不下的批次即停止，不拆批、不跳批。Agent 在同轮计量请求中核查、总结并决策，不另发总结请求，不推测缺失的业务结果。
- 深度压缩时，摘要同时保留当前错误与尚未消费的历史错误，例如 `MODEL_REFUSAL` 后又遇 `CONTEXT_LENGTH_EXCEEDED`。本轮有界临时队列仅保存安全枚举，收到计量有效且非拒绝的 Agent 响应才清空。每条事实只带一次，计入请求字节数和摘要指纹；普通追加路径不变。
- 上游明确拒绝超长上下文后，只发送更小且符合本地字节限制的请求，同轮不重复发送相同的摘要请求。只有摘要带工具仍超过本地字节上限时才尝试去掉工具。不能继续纠偏时，上游 400 或模型明确拒绝报 `MODEL_UNAVAILABLE`，本地超限报 `MODEL_INPUT_LIMIT`。
- 未发生模型纠偏时，缓存回放保持原样。模型纠偏后，已有历史消息不因重放而改写。重复写入命中本轮缓存时不再派发，新增的重放结果标记 `data.replayed: true` 并移除 `failBlocker`，不能作为新的复审证据。除压缩时实际省略的回执只重放结构化摘要外，保留原业务正文及其他字段。历史事件仍按原规则上报。
- `LONG_TASK_MODEL_HTTP_ERROR` 记录脱敏诊断。`httpStatus` 是代理状态；只有通过结构校验的 `upstreamStatus`、`reasonCode`、`param` 才作为上游事实。CLI 自己读不到代理错误体时，即使诊断是 `UNREADABLE_ERROR_BODY`，也不能回灌。
- 不原样重发请求，不写入持久会话，不自动重派工具。上游 400、`MODEL_REFUSAL` 和本地输入超限每轮合计最多 3 次，计入共享的 100 次纠偏额度。沿用原鉴权、路由、计量、步数、截止和取消限制，保留工具禁用状态及写入防重；模型错误不是业务回执或失败复审证据。
- 先升级 CLI，再升级 Java 计量代理。旧代理若仅凭文案误报超限，且未提供可识别的冲突参数，CLI 无法纠正该分类。两端配套更新前，不能保证所有非超限拒绝都保留完整上下文。

### 2026-12-26：参数重写与失败复审

CLI 的 `INVALID_TOOL_ARGS` 表示整批参数解析失败，可按 `position`（从 1 起）和 `tool` 定位首错，再核对整批。宿主 `INVALID_ARGUMENTS` 只拒绝当前调用；`missingFields`、`validationErrors` 提供声明路径、原因及可选类型和枚举，不回显输入值，不能推断同批其余调用未执行。

只有宿主授权目录显式声明布尔值 `readOnly: true` 的查询，才可用相同参数绕过 CLI 本轮回执及已核实操作的重放，重新请求宿主。Lens 仅对注册为非写入的画布读取和任务查询作此声明。缺省、字符串值及写入仍遵守防重规则。可重读不等于已实查，宿主返回历史回执也不代表状态更新。

原生长任务仅对本轮宿主授权 `readOnly: true` 的查询使用独立请求超时，并在连接瞬断、单次超时、空正文或 HTTP 502/503/504 时以相同操作号、调用号和参数退避重试最多 3 次。耗尽后或收到其他 5xx、408、429 时，按调用号向模型返回 `transport.code=TASK_LOOKUP_FAILED`、`reason`（`NO_RESPONSE`、`EMPTY_BODY` 或 `HTTP_ERROR`）、`attempts` 和可用的 `httpStatus`。它不是业务回执，不作复审证据，不登记未确认写入或清除已有任务；同批后续写入不派发，返回 `transport.code=NOT_DISPATCHED`。

模型根据模板决定是否用 `WAIT` 和 `wait: {"mode":"TIMER","timeoutSeconds":30}` 定时续查，查询目标写入 `progress`。有效宿主回执按原协议传递，不把业务终态视为通信异常。其他 4xx、非法回执、取消、整单截止和写入失败均不走查询重试；会话事件及关权仍须宿主明确确认，宿主持续不可用时不能跳过确认提交等待。

宿主 V30 技能草稿要求有条件时实际复查；这不是 CLI 自动调用查询的保证。公开原因只陈述已核实的业务事实，不输出原始参数、下游错误正文或凭据。

模型工具参数解析报 `INVALID_TOOL_ARGS` 时，整批不执行，保留此前回执并要求模型重写该批；越权、重复调用号等错误不按参数错误放行。首次 `FAIL` 先退回复审，不能原样重复原因。未要求宿主签发且没有新核实结果时，须在 `failReview` 提供独立证据 `evidence` 和 `blocker`（`AUTHORIZATION`、`CONTENT_POLICY` 或 `NO_SAFE_ACTION`）。参数重写和失败复审各最多 3 次，同时受总纠错额度限制；复审不扩大授权，也不自动重派任务。

`CANVAS` 生成模式的结构化目录声明 `failReviewRequired: true` 时，首次 FAIL 仅退回复审；最终 `failReview` 必须附 `gap`、`evidence`、`requiredFix` 三项互异且脱敏的公开短句，并引用本轮最新有效批次（`failReviewBatch`）的 `data.kind`、`data.operationId`、`data.failBlocker` 作为 `source`、`operationId`、`blocker`。仅接受宿主核实的 `AUTHORIZATION`、`TASK_FAILED`、`NO_SAFE_ACTION`；无只读目录且本轮未派发工具不能只凭 `NO_READ_TOOL` 宣告失败，仍需本轮真实失败回执；不等于无权。任务复查使用首次退回后带公开目的的只读实查，查询失败不代表任务失败，不得重投；同步失败无需重做收费操作。会话接口必须确认 `accepted: true` 并返回相符的 `attemptId` 和 `recordedEventId`，否则不能按 Agent 失败结案。证据持续不合法以 `FAIL_REVIEW_INVALID` 和 `reviewIssue` 留下框架诊断，取消、截止不携带该诊断。

严格复核每次退回都会写 `LONG_TASK_FAIL_REVIEW_REJECTED`。按 `runId` 和领取版本 `claimVersion` 检索，用 `modelNumber`、已用纠偏次数 `failureRetries`、候选数 `candidateCount`、`issue`、`detail` 和 `exhausted` 还原顺序。`FIRST_FAIL` 是首次例行退回，不等于终态。再次退回会向模型反馈具体校验问题，区分没有可用候选与引用不匹配；不记录模型正文、证据文本或原始回执。仅以宿主终态审计判定整单结果，不从拒绝日志推断业务失败。 超出纠偏提示长度时只省略完整候选并明示数量，不截断操作编号，不修改实际校验集合。

严格复核因 `FAIL_REVIEW_INVALID` 停止时，CLI 日志中的最后一次 `detail` 与终态事件 `reviewDetail` 对应。仅当 Lens 本轮目录明确声明 `reviewDetailSupported: true` 才在原 `FRAMEWORK_STOP` 事件中附带该枚举；旧目录仍只传 `reviewIssue`。Lens 校验细分原因与所属类别后保存在原审计正文，仅管理员查看。首次例行退回、取消、截止、其他终态不附带拒绝细节，不上传被拒的模型正文。

`CANVAS` 生成轮次固定返回 `failReviewRequired: true`、`reviewDetailSupported: true`、`reviewContextRequired: true`，不再通过 `reviewContextSupported` 协商。`failReview.context` 必须逐字段复用本批最新合格回执的 `data.reviewContext`，不再保留无 `context` 的旧协议路径，也不接受仅以 `NO_READ_TOOL` 结案。工具顺序用 `reviewStep` 与回执步骤对齐。工具、节点、任务、状态和具体业务码由宿主回执提供，不能从模型描述猜测。业务流程不是固定枚举；新协议只要求模型依据实际计划在 `failReview.workflow` 自由报告受阻环节，不作为回执真假判定或固定分类查表依据。可重试或未确认的操作须打回 Agent 分析，不自动重派。终态用 `MATCHED` 区分核实过的候选与仅作定位的 `LAST_RECEIPT`；没有匹配证据不代表节点失败。格式错误使用 `reviewField` 与 `reviewRule` 定位，不等同于素材审核。素材 HTTPS 引用在摘要中归一化，原始回执不因此改写。失败复核的规则判定只由 CLI `FailureReview` 执行，Lens 只核对当前账本的签发锚点，不二次判定 workflow 或公开文案。此版硬切换：先升级 Lens 回调节点，再升级 agents-cli，最后启用 V8 模板。

Lens 的远程工具拒绝、媒体终态失败、拆镜回执缺失及查询异常是不同事实；查询成功不代表生成成功。角色图原位限制来自宿主 V29 技能脚本，不是 CLI 新增的重提能力。

### 运行调度与状态查询

长任务在并发上限内跨单滚动补位：有空位即可领取其他就绪任务，不必等同批慢任务结束，仍遵守同一任务互斥和租约。**超时调整（仅 9098/18898 已部署，不代表线上全量部署）**：工具执行不再套用短请求超时，仍受整单截止时间、租约取消和服务停机约束。

Lens 仅向具备授权的同一恢复链提供拆镜回执 `requestId`，可作为 `splitRequestId` 分页只读复查，不能凭历史文本赋权。任务本人在宿主恢复接口附加的 `resumeInstruction` 经 `contextRefs` 传递，不改变原交付约束，也不启用运行中问答。

`POST /internal/background-long/{runId}/statuses` 只读批查同一 provider、tenant 下的运行状态。沿用长任务鉴权及 `Content-Type: application/json`。正文 `{"runIds":["run-a","run-b"]}` 去重前限 1～100 项，首项须与路径及 `X-Run-Id` 一致。响应 `runs` 按首次出现顺序去重，每项含 `runId`、`sessionId`、`status`、`revision`，可附 `attemptId`、`errorCode`、`waitReason`。未找到的项省略，其他错误整批失败；缺项不代表完成。

自由画布 V2 后台不与用户交互，不接受用户回复作为继续条件；仅等待业务任务或定时唤醒。按当前 `deadlineAt` 与实际时间计算剩余预算，普通唤醒不续期。每批公开计划、目的和 TODO，按真实回执更新状态；跨唤醒按来源运行追溯历史，不以计划、工具提交或等待结束推断交付成功。

Lens 通过 `catalog.contextRefs` 按输入原序提供 `sourceImages`、`sourceAudios`、`sourceVideos`。序号从 1 开始，同类同址共享 `ref`；已绑定图片可带 `nodeId`。Agent 按需求引用或建节点，不按图号猜角色，不自动铺图。全镜回读是宿主成片技能要求，不是通用 CLI 的固定流程。

Lens 模式默认开启且零新增必填配置：复用已有 `AGENTS_API_BASE_URL`（Lens 根地址加 `/api/canvas/agent/llm/v1`）、`AGENTS_REDIS_URL` 或 `REDIS_URL` 和现有 `--token` 后执行 `node dist/cli/index.js serve --host 127.0.0.1 --port 8799`，同一条 HTTP 服务/同一个端口同时提供 chat 路由（`/chat`、`/sessions`、`/collab/status` 等）、旧后台 `/internal/background/runs` 和新长任务 `/internal/background-long/{runId}`（含 `/wake`、`/cancel`、`/statuses`、`/reconcile`、`/check-limits`）。长任务 handler 挂在 chat 鉴权之前、与旧后台同层，三路鉴权互不串用。`AGENTS_LONG_TASK_ENABLED` 只接受 `true` / `false`（trim 后不区分大小写，空值按未设置）：不设时默认 true 且仅在既有 Lens 代理与 Redis 地址都配齐时自动启用；设为 `false` 显式关闭，关闭只移除长任务路由，不影响 chat 与旧后台。Lens 代理但未配 Redis 的旧本地/测试脚本保持原 chat，不自动启用长任务；拼写错误或其它值按 INVALID_LONG_TASK_CONFIG 拒启，不静默开启。Lens 模式从 `AGENTS_API_BASE_URL` 去掉 `/api/canvas/agent/llm/v1` 推导宿主根，默认 `providerId=lens`、`tenantId=default`；可信内网 HTTP（如 `172.17.20.188`，复用 trustedHttpHost 范围）允许，其他明文地址与公网仍必须 HTTPS。`AGENTS_LONG_TASK_CONFIG` 保留为可选高级覆盖：显式身份和持久化配置（providerId、tenantId、prefix、buckets、checkpointKey）优先且不得被默认值覆盖。显式启用但缺必填配置、未配置 Redis 或无法连接 Redis 则拒启。启用时 `createRuntime` 保持 privateData / general profile 并禁用本地技能；`/health.capabilities.longTasks=true`。模型连接与聊天共用 `AGENTS_API_KEY`、`AGENTS_API_BASE_URL`。`--token` 是 chat token，也是长任务双向凭据与缺省 checkpoint 密钥的唯一派生源。

配置结构示例（端口、容量和计时值仅演示字段，不是部署建议；占位密钥须由密钥管理服务替换，不要连接付费模型或真实渠道）：

```json
{
  "peer": {
    "providerId": "mock", "tenantId": "demo", "baseUrl": "http://127.0.0.1:8100"
  },
  "prefix": "lens:canvas:agent:long", "buckets": 16, "checkpointKey": "<64位十六进制独立随机密钥，可选>",
  "maxSteps": 60, "maxInputBytes": 500000, "maxCallCostMicros": 1, "maxRunCostMicros": 9600,
  "tickMs": 1000, "leaseMs": 60000, "retryMs": 1000, "batch": 500, "maxTurns": 60, "timeoutMs": 600000
}
```

- 默认运行参数集中定义（`LONG_TASK_DEFAULTS`，Lens 模式无显式 JSON 时使用）：`prefix=lens:canvas:agent:long`、`buckets=16`、`maxSteps=60`、`maxTurns=60`、`maxInputBytes=500000`、`maxCallCostMicros=1`、`maxRunCostMicros=9600`、`tickMs=1000`、`leaseMs=60000`、`retryMs=1000`、`batch=500`、`timeoutMs=600000`、`providerId=lens`、`tenantId=default`；显式 JSON 同名项覆盖默认。
- `checkpointKey` 可省略：显式 JSON 字段优先，其次可选 `AGENTS_LONG_TASK_CHECKPOINT_KEY`；两者都未配时由同一 `--token` 以 `HMAC-SHA256(key=UTF8(trim(token)), message=UTF8("lens-background-long-v1:checkpoint"))` 派生 64 位小写 hex 稳定加密键，检查点加密保持开启。**轮换 internal token 会改变派生的 checkpoint 密钥，导致旧检查点不可解密**：轮换前先将原 checkpointKey 显式固定到 JSON 或 `AGENTS_LONG_TASK_CHECKPOINT_KEY`，已有显式密钥不随 token 轮换变化。
- 一个进程只绑定一个 `(providerId, tenantId)`，宿主根地址 `baseUrl` 不含 `/api/lens/background-long`，远程默认须 HTTPS；可信内网 HTTP 复用 trustedHttpHost 范围（如 172.17.20.188），公网 HTTP 拒绝。Lens → CLI 入站运行接口根为 `/internal/background-long`；CLI → Lens 宿主回调根为 `/api/lens/background-long`。`--token`（trim 后 UTF8）经 HMAC-SHA256 派生双向凭据：消息 `lens-background-long-v1:service` 得 Lens→CLI 入站 Bearer，消息 `lens-background-long-v1:callback` 得 CLI→Lens 回调 Bearer，输出小写 hex；JSON `peer` 不再接受 `token` / `hostToken` 字段（按未知字段拒启）。检查点密钥独立，且不得与派生凭据、聊天 token 或模型 API key 复用。**`AGENTS_LONG_TASK_CONFIG` 已移除 `model` 配置，不包含模型 URL、密钥、模型名、free 或 allowPaid；旧字段会按未知字段拒绝启动。** 模型请求只发给 Lens 画布 LLM 计量代理，连接用环境 `AGENTS_API_BASE_URL` + `AGENTS_API_KEY`。`AGENTS_API_BASE_URL` 必须是 Lens 根加 `/api/canvas/agent/llm/v1`；缺失或非法拒启。每轮 `catalog.model` 仍是可信目录指定的主模型名，任务请求不能覆盖。它用于发起请求，不用于校验响应模型名。完整 `usage` 仍必填。
- 长任务 Redis 与 chat 同约定：优先环境变量 `AGENTS_REDIS_URL`，没有则 `REDIS_URL`（均 trim），把地址原样交给 node-redis `createClient({ url, disableOfflineQueue: true, socket: { reconnectStrategy: false } })`；使用独立客户端和 `prefix`，不复用聊天连接或缓存。兼容 `redis://` / `rediss://` 地址，不读取、不解析也不校验 `seeds` / `tls` / `username` / `password` 等拓扑字段；`AGENTS_LONG_TASK_CONFIG` 的旧 `cluster` 字段按未知字段拒启。两个环境变量都缺失时启动失败，不降级到内存。前缀按宿主和租户自动分区；同一组副本必须共享配置、桶数和稳定密钥。变更前缀、桶数或密钥前须先处理存量数据。
- `tickMs` 是扫描间隔，单进程上批未结束则跳过本次扫描；`batch` 是单进程同时在途执行上限（也是单次领取上限，默认 500）；`leaseMs` 是执行租约，`retryMs` 是技术重试间隔，`timeoutMs` 限制单轮执行或一次订阅、验收、封权调用。
- `PUT /internal/background-long/{runId}` 可带 `"limits":{"maxSteps":80,"maxTurns":65}`。`maxSteps` 是每轮普通模型决策步数（一批工具算一步，末步留给决策），`maxTurns` 是整单累计领取次数。两项分别优先使用启动值，否则使用部署 `maxSteps` / `maxTurns`，部署项未配时各为 60。仅接受 60 到 2147483647 的 JSON 整数，不做类型转换或静默截断；其他 `limits` 业务字段保留但不控制额度。
- `POST /internal/background-long/{runId}/check-limits` 使用相同鉴权，正文只接受 `{"limits":{"maxSteps":80,"maxTurns":65}}`，返回 `{"accepted":true,"limits":{"maxSteps":80,"maxTurns":65}}`。不查写运行记录、不调用模型；宿主可在首次创建业务资源前预检。实际启动仍须在入队前核验；限额格式错或计费最坏上界超过部署授权分别返回 HTTP 400 `INVALID_LIMITS` / `INVALID_MODEL_BUDGET`。
- 有效双限额随 `start` 冻结入 Redis 快照，重投、跨副本唤醒、核对和恢复不会随模板或部署默认值改变；旧快照缺少的项按 60 读取。恢复时继承父执行累计 `claim`，没有剩余轮次即拒绝。部署预算按 `maxTurns × (maxSteps + 100) × maxCallCostMicros ≤ maxRunCostMicros` 核验，执行前按冻结值复核；申请提高任一项时需同步确认整单授权。`maxCallCostMicros` / `maxRunCostMicros` 只是部署预检上界，不是实际账单硬顶，实际计费以命中的数据源和模型渠道为准。
- 唯一日志入口是 `POST /api/lens/background-long/session/events`，过程 `role:error` 带独立 `errorCode`。确定停止只投递一次语义的 `events:[{type:"FRAMEWORK_STOP",role:"status",id,at,status,errorCode,...}]`，外层 `{runId,sessionId,attemptId,claimVersion}`；无轮次 `attemptId:null`，取消 `CANCELLED` 的码为 null。错误码包括 `STEP_LIMIT`、`TURN_LIMIT`、`DEADLINE` 等；真实远程调用用 `providerKind:remote`、`tool`、`callId`、`operationId`、`phase`、`taskIds` 或独立 `userTaskId` 定位，非工具错误用 `module/method` 定位。不带原始参数或密钥。GET 可查 `errorCode` 与 `trace`。
- 终态与加密待发日志在同一哈希标签键内原子写入，独立有界批次补投，收到 `accepted:true` 才确认。`PUT /api/lens/background-long/runs/{runId}/seal` 仅封权（`runId,sealId,reasonCode`），不是日志接口。持续不可达时同步尝试最多三次或至截止，标 `sealPending` 异步补偿；已交付仅核实原 `deliveryId` 及 `accepted:true` 的真实 `receipt.result`，凭证缺失最多查三次，仍不可核实报 `DELIVERY_UNCONFIRMED`，不重新提交。
- 请求工具前与收到回执后在租约内持久化操作关联；异常、在途失租有待查操作时转 `CHECKING`。只读 `POST /api/lens/background-long/tools/receipts` 按本轮操作号每批最多 128 项核对；有在途任务则等至终态或截止，实际成功、失败、取消结果回灌 `continuation.checkedOperations`，不重派同号操作。无可信回执时有限只读复查，仍不明记 `FAILED/OPERATION_UNCONFIRMED`，只表示长任务停止，不能据此推断外部业务未执行。正常同步结果无需任务编号，`userTaskId` 不当作队列号。
- `GET /health` 返回 chat 能力，启用长任务时额外含 `capabilities.longTasks:true`。`PUT /internal/background-long/{runId}` 启动，正文包括 `requestId`、`goal`、`scopeRef`、`toolSetRef`、`deadlineAt`（UTC ISO 时间），可传 `locale` 及 `recoveryOf`（见恢复说明）。同路径 `GET` 查询；追加 `/wake`、`/cancel` 后用 `POST` 提交命令。请求须携带 `Authorization: Bearer <service 派生凭据>`（`lens-background-long-v1:service`）、`X-Provider-Id`、`X-Tenant-Id`、`X-Run-Id`、`X-Request-Id`；有正文时使用 `Content-Type: application/json`。完成须经过宿主证据验收。
- 每轮组装模型请求前，CLI 调用宿主 `POST /api/lens/background-long/tools/catalog` 取 `allowedTools`、`rules`、`contextRefs`、`catalogDigest`、`model` 与 `modelMode`（固定 `METERED`）。`model` 只取 Lens 严格主数据源模型名并纳入目录摘要；CLI 不带本地模型名或密钥，缺失/模式不符拒调用。system prompt 与 `tools` 由 agents-cli 自行装配；`catalogDigest` 只是当前模板目录摘要，不是执行权。Lens 侧保存业务幂等台账（reports/submitted/seen、sealed/delivery）与画布工作区快照（claim、closed、flow、deadlineMs 等业务字段）；CLI 的 attempt、租约、执行权与检查点在 agents-cli 的 Redis run 记录。`turns/open` 已删除，`POST /api/lens/background-long/turns/close` 仍用于每轮关轮（只结束当前回合，不是业务终态）。
- Lens 后台手动唤醒：任务本人通过 `POST /api/lens/long-tasks/{runId}/recover` 请求续跑已到期的 `FAILED / DEADLINE` 任务。Lens 按通用设置（默认 30 分钟）计算新期限；续跑可能产生额外费用。
- CLI 恢复：`PUT /internal/background-long/{newRunId}` 的 start 可显式带 `recoveryOf`=旧 CLI runId。CLI 校验旧 run 存在且 status=FAILED、scopeRef/goal/inputRefs/entryRef/toolSetRef/locale/limits/expectedDelivery 相同。新 `deadlineAt` 必须在未来；只有旧 run 的 `errorCode=DEADLINE` 且存储时钟已到旧截止时间时，才允许延长，否则不得晚于旧截止时间。已用轮数达到 `maxTurns` 时拒绝恢复（`TURN_LIMIT`）。新 runId 必须=sha256(JSON.stringify(["canvas-recovery",providerId,tenantId,oldRunId])).slice(0,32)，requestId 必须="recover-"+newRunId；并继承旧 claim（累计预算不重置）。新 run 的 sessionId 沿用旧逻辑会话（正常首次执行时 sessionId=runId）。旧 run 终态不改，新 state 的 tasks/facts/processed/receipts 为空，不复制旧授权/已处理事件/output。同 newRunId+同 body 重投按 digest 幂等；不同 body 为 CONFLICT。
- `operationId = SHA-256(JSON.stringify([providerId, tenantId, sessionId, scopeRef, toolName, args]))`（对象键递归排序、数组保序）；使用稳定 sessionId 而不是 runId，恢复后换 runId、同 sessionId+同工具+同参数仍得到同一个 operationId，宿主可依此重放原已受理回执而不重复派发。
- `continuation` 包含 `progress`、`events`、`deliveredEventIds`、`taskIds`、`remainingTaskIds`、`unknownTaskIds`、`wakeReason`、`userReply`、`missingCriteria`、`output`；WAIT 决策的公开 `output` 会保存并带入下一轮（同时清 userReply/wakeReason，未确认事件仍用 pending，不提前写 processed）。传给模型前会剔除 `continuation.output.processedEventIds` 里的历史确认字段；`processedEventIds` 只能引用当轮 `continuation.deliveredEventIds` 的无重复子集，缺省按零确认处理。执行器落地决策前校验确认字段，非法时以同轮纠错回灌（计入 100 次共享额度并禁用工具），耗尽才以 `INVALID_CONFIRMATION` 停止；CLI 日志 `LONG_TASK_INVALID_CONFIRMATION` 记录 action、失败原因、`deliveredEventIds` 和安全 ID 形态的 `processedEventIds`（ID 截断；非 ID 文本只记类型与长度，不记模型正文或思考）。每轮领取执行前另打 `LONG_TASK_DELIVERED_EVENT_IDS` JSON（runId、attemptId、claimVersion、wakeReason、完整 deliveredEventIds；空数组也记录），用于回查每轮实际交付给模型的事件集合。每轮纠偏共享 100 次额度（含模型请求拒绝和非法决策纠偏；普通决策仍受 maxSteps 限制），遵守截止/取消/signal 与权限，非法文本决策纠错轮不下发 tools 且即使输出 tool_calls 也拒绝派发；诊断日志只记类型/length/action、不记原文。计费最坏上界按 `maxTurns × (maxSteps + 100) × maxCallCostMicros ≤ maxRunCostMicros` 校验（不满足即 INVALID_MODEL_BUDGET）；循环每次请求前显式 signal.throwIfAborted，maxInputBytes 仍按每次实际发出的完整 body 检查。

- WAIT 决策强约束：必须顶层 `wait` 对象（只在 `progress` 里写 wait/waiting 文本不能替代）；业务等待 `mode` 仅 ALL（等所列 taskIds 全部终态）或 ANY（任一终态），`taskIds` 必须是非空、无重复、已受理的真实 taskId（只能来自工具回执 `data.tasks` 或 `continuation.taskIds`，不能是节点/事件编号），`timeoutSeconds` 必须是正整数且实际到期取整单 deadline 的较小值；纯定时用独立契约 `wait:{mode:"TIMER",timeoutSeconds:60}` 且不得带 taskIds；不新造字段。合法业务示例：`{"action":"WAIT","wait":{"mode":"ANY","taskIds":["<真实已受理taskId>"],"timeoutSeconds":120},"processedEventIds":[],"progress":{}}`。提交前按模式自检（业务等待 mode=ALL/ANY 要 mode/taskIds/timeoutSeconds 齐全合法；TIMER 只 mode/timeoutSeconds 且不得带 taskIds）；不合法只回灌文字纠错（不再调用/派发工具），反馈含可执行示例与范围。
- 历史 UNKNOWN 受控核对恢复（新任务不再产生该状态）：`POST /internal/background-long/{runId}/reconcile`，正文必须恰好 `{commandId, expectedRevision, attemptId}`（多/少字段 INVALID_RECONCILE）。仅当 row.status=UNKNOWN、errorCode=TURN_OUTCOME_UNKNOWN、row.revision===expectedRevision、row.attemptId===attemptId、now<deadline、claim<maxTurns 才允许原子 CAS→READY（revision+1、dueAt=now、清 errorCode，state 记 reconcile）；下一次领取 claim 自动 +1，旧 claim 不得继续。宿主必须先核实原执行已关轮、ledger 无 dispatch/delivery、回执齐全、未过期且本轮无派发；旧 commandId/expectedRevision 的核对不能重启后续 UNKNOWN（同 commandId+expectedRevision 的并发/重试幂等，当前又是 UNKNOWN 时 CONFLICT）。GET view 暴露 claim 与 attemptId（异常轮绑定用）。

- 交付证据契约：宿主每轮在 `catalog.contextRefs.deliveryEvidence` 提供；CLI 将该对象 JSON 拼进当轮 system prompt。verify 缺失时 host 返回 `missingEvidence` 写入 state 并回灌下一轮 continuation；CLI 不硬编码 taskIds/nodeIds/summary 业务字段，不以 summary 自述作为交付证据。
- catalog 连接失败视为已确定未派发：executor 将 catalog 的 UNAVAILABLE 映射 `CATALOG_UNAVAILABLE`（模型未调用、无工具）；runtime 在同一 claim 快照校验后最多 3 次延迟 `retryMs` 转 READY（state.catalogRetry），耗尽才 stop FAILED errorCode CATALOG_UNAVAILABLE。仅 catalog 阶段重试，不重放工具。
