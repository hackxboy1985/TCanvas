// 用独立目录和本机模型替身，检查镜像实际 serve 入口发出的工具清单和上下文。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const dir = await mkdtemp(join(tmpdir(), "agents-private-test-"));
const data = join(dir, "data");
const workspace = join(data, "workspace");
const privateDir = join(data, "agents-private");
const db = join(privateDir, "receipts.sqlite");
const marker = randomUUID();
const token = randomUUID();
const seen = [];
const model = createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  seen.push(JSON.parse(text));
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({choices: [{ finish_reason: "stop", message: { role: "assistant", content: "已核对" } }]}));
});
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
const endpoint = "http://127.0.0.1:" + await listen(model);
const probe = createServer();
const port = await listen(probe);
await new Promise(resolve => probe.close(resolve));
await mkdir(workspace, { recursive: true });
await mkdir(privateDir, { mode: 0o700 });
await writeFile(join(privateDir, "AGENTS.md"), marker);
const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/cli/index.js", import.meta.url)),
  "serve", "--host", "127.0.0.1", "--port", String(port), "--token", token, "--no-stream"], {
  cwd: dir, stdio: ["ignore", "pipe", "inherit"], env: {
    HOME: dir, AGENTS_HOME: join(dir, ".agents"), AGENTS_WORKSPACE_ROOT: workspace,
    AGENTS_PROFILE: "code", AGENTS_API_STYLE: "chat", AGENTS_API_BASE_URL: endpoint + "/v1",
    AGENTS_API_KEY: randomUUID(), AGENTS_MODEL: "fixture", AGENTS_BACKGROUND_API_KEY: randomUUID(),
    AGENTS_BACKGROUND_MODEL_URL: endpoint + "/v1/chat/completions", AGENTS_BACKGROUND_MODELS: "fixture",
    AGENTS_BACKGROUND_TOKEN: randomUUID(), AGENTS_BACKGROUND_RECEIPT_DB: db,
    AGENTS_BACKGROUND_CHECKPOINT_KEY: randomBytes(32).toString("hex"),
  },
});
const exit = once(child, "exit");
const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
try {
  const lines = createInterface({ input: child.stdout });
  await new Promise((resolve, reject) => {
    lines.on("line", line => { if (line.includes("HTTP server listening")) resolve(); });
    exit.then(() => reject(new Error("服务未正常启动")));
  });
  assert.equal((await stat(db)).mode & 0o777, 0o600);
  const post = extra => fetch("http://127.0.0.1:" + port + "/chat", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ userId: "fixture", prompt: "测试工具清单", stream: false, ...extra }),
  });
  assert.equal((await post({localResourcePaths: [privateDir]})).status, 403);
  assert.equal((await post({privilegedLocalAccess: true})).status, 403);
  assert.equal(seen.length, 0);
  assert.equal((await post({})).status, 200);
  assert.ok(seen.length > 0);
  const names = new Set(seen.flatMap(body => (body.tools ?? []).map(item => item.function.name)));
  assert.ok(!JSON.stringify(seen).includes(marker));
  for (const name of names) assert.ok(["TodoWrite", "task_create", "task_update", "task_get", "task_list", "task_claim"].includes(name), name);
  console.log("真实 serve 工具清单：", [...names]);
  console.log("私有目录标记未进入模型；本地路径及特权请求被拒绝。");
} finally {
  child.kill("SIGTERM");
  const [code] = await exit;
  clearTimeout(timer);
  model.close();
  await rm(dir, {recursive: true, force: true});
  assert.equal(code, 0);
}
