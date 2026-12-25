// 先编译 agents-cli，再执行 node scripts/verify-background-isolation.mjs。
// 启动真实 HTTP 服务和 AgentRunner。模型使用本机协议替身，工具只读本次测试的内存记录。
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startAgentsHttpServer } from "../dist/server/http-server.js";
import { AgentRunner } from "../dist/core/agent-loop.js";
import { HookRunner } from "../dist/core/hooks/runner.js";
import { ToolRegistry } from "../dist/core/tools/registry.js";
import { SkillLoader } from "../dist/core/skills/loader.js";
import { LLMClient } from "../dist/llm/client.js";

const host = "127.0.0.1";
const cwd = mkdtempSync(join(tmpdir(), "agents-isolation-"));
const chatMarker = randomUUID();
writeFileSync(join(cwd, "AGENTS.md"), chatMarker);
const chatToken = randomUUID();
const modelKey = randomUUID();
const chatPath = "/api/canvas/agent/llm/v1";
const callbackPath = "/api/lens/background-agent";
function sharedKeys() {
  const derive = purpose => createHmac("sha256", chatToken).update("lens-background-v1:" + purpose).digest("hex");
  return { service: derive("service"), callback: derive("callback"), grant: derive("grant") };
}
const keys = sharedKeys();
function signed(run, definitions, grantKey) {
  const toolGrant = Buffer.from(JSON.stringify(definitions)).toString("base64url");
  const payload = [run.attemptId, run.claimVersion, run.scope, run.skill, run.packageDigest, run.deadlineAt, toolGrant].join("\n");
  return { ...run, remoteTools: definitions.map(item => item.name), toolGrant,
    toolSignature: createHmac("sha256", grantKey).update(payload).digest("hex") };
}
const rules = "只使用任务内的工具返回 JSON";
const skill = "check@v1";
const packageDigest = createHash("sha256").update(skill + "\n" + rules).digest("hex");
const definition = { name: "fetch_record", description: "查询当前任务记录", parameters: { type: "object" } };
const records = ["first", "second"].map(scope => ({ scope, attemptId: randomUUID(), input: { key: randomUUID() }, secret: randomUUID(), calls: 0, turns: 0 }));
let chatSeen = false;
let historySeen = false;
const errors = [];
const upstream = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    const send = value => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    const answer = content => send({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] });
    if (req.url === callbackPath + "/tools/execute") {
      assert.ok(req.headers.authorization === "Bearer " + keys.callback);
      const record = records.find(item => item.attemptId === data.attemptId);
      assert.ok(record);
      assert.deepEqual(data, { attemptId: record.attemptId, scope: record.scope, claimVersion: 1, skill, packageDigest,
        providerKind: "remote", toolName: definition.name, args: {}, toolCallId: "shared" });
      record.calls++;
      await delay(25);
      return send({ content: record.secret });
    }
    assert.equal(req.url, chatPath + "/chat/completions");
    assert.ok(req.headers.authorization === "Bearer " + modelKey);
    if (data.messages.some(m => m.role === "user" && m.content === chatMarker)) {
      for (const item of records) assert.ok(!body.includes(item.secret) && !body.includes(item.input.key));
      chatSeen = true;
      if (data.messages.some(m => m.role === "user" && m.content === "继续")) historySeen = true;
      return answer("聊天回执");
    }
    const record = records.find(item => JSON.stringify(item.input) === data.messages[1].content);
    assert.ok(record);
    assert.ok(!body.includes(chatMarker) && !body.includes("聊天回执"));
    const messages = [{ role: "system", content: rules }, { role: "user", content: JSON.stringify(record.input) }];
    const assistant = { role: "assistant", content: "", tool_calls: [{ type: "function", id: "shared", function: { name: definition.name, arguments: "{}" } }] };
    assert.deepEqual(data.tools, [{ type: "function", function: definition }]);
    if (++record.turns === 1) {
      assert.deepEqual(data.messages, messages);
      return send({ choices: [{ finish_reason: "tool_calls", message: assistant }] });
    }
    assert.deepEqual(data.messages, [...messages, assistant, { role: "tool", tool_call_id: "shared", content: record.secret }]);
    return answer(JSON.stringify({ value: record.secret }));
  } catch (error) { errors.push(error); res.writeHead(400).end(); }
});
async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}
const url = "http://" + host + ":" + await listen(upstream);
const probe = createServer();
const port = await listen(probe);
await new Promise(resolve => probe.close(resolve));
Object.assign(process.env, {
  REDIS_URL: "", AGENTS_REDIS_URL: "", AGENTS_REPO_PATH: cwd, AGENTS_API_KEY: modelKey, AGENTS_API_BASE_URL: url + chatPath,
});
const config = { apiBaseUrl: url + chatPath, apiKey: modelKey, model: "fixture", apiStyle: "chat", stream: false,
  workspaceRoot: cwd, skillsDir: join(cwd, "skills"), memoryDir: ".agents/memory", skillsEnabled: false,
  worldApiUrl: "", maxTurns: 4, maxSubagentDepth: 0, agentIntro: "聊天专用" };
const runner = new AgentRunner(config, new ToolRegistry(), new LLMClient(config), new SkillLoader(config.skillsDir), new HookRunner([]));
let server;
try {
  server = await startAgentsHttpServer({ runner, cwd }, { host, port, token: chatToken });
  const root = "/internal/background/runs";
  const request = async (path, key, body, scope, status = 200) => {
    const response = await fetch(server.url + path, { method: body ? "POST" : "GET", signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", ...(scope ? { "X-Run-Scope": scope } : {}) },
      body: JSON.stringify(body) });
    assert.equal(response.status, status);
    return response.json();
  };
  const chat = async prompt => {
    const reply = await request("/chat", chatToken, { prompt, sessionId: records[0].attemptId, userId: "local", stream: false });
    assert.equal(reply.text, "聊天回执");
  };
  await chat(chatMarker);
  await request(root, chatToken, {}, undefined, 401);
  await Promise.all([chat("继续"), ...records.map(async ({ attemptId, scope, input, secret }) => {
    const run = signed({ attemptId, scope, input, skill, rules, packageDigest, model: "fixture", claimVersion: 1,
      maxTokens: 100, deadlineAt: new Date(Date.now() + 15000).toISOString() }, [definition], keys.grant);
    await request(root, keys.service, run, scope, 202);
    const path = root + "/" + attemptId;
    await request(path + "/cancel", keys.service, {}, "wrong", 404);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const receipt = await request(path, keys.service, undefined, scope);
      if (receipt.status !== "RUNNING") {
        assert.equal(receipt.status, "SUCCESS");
        assert.deepEqual(JSON.parse(receipt.envelope.choices[0].message.content), { value: secret });
        return;
      }
      await delay(15);
    }
    assert.fail("后台任务超时");
  })]);
  await chat("继续");
  assert.ok(chatSeen && historySeen, "未观察到真实聊天会话历史");
  for (const record of records) assert.deepEqual([record.turns, record.calls], [2, 1]);
  console.log("同服务隔离通过：3 次聊天、2 个并发后台任务、4 轮后台模型请求、2 次独立工具回调，聊天会话与尝试同名。");
} finally {
  await server?.close();
  upstream.close();
  if (errors.length) throw errors[0];
}
