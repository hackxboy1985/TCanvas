import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { adminPage, adminScript, adminStyle } from "./long-task-admin-page.js";

test("监控页资源只引用同源路径，无内联脚本、样式及动态 HTML", () => {
  const html = adminPage();
  assert.ok(html.includes('href="/admin/app.css"'));
  assert.ok(html.includes('src="/admin/app.js"'));
  assert.doesNotMatch(html, /<style|style=| on[a-z]+=|<script[^>]*>[^<]/i);
  assert.doesNotMatch(html + adminScript() + adminStyle(), /https?:|innerHTML|insertAdjacentHTML|document[.]write|@import/);
  assert.match(adminStyle(), /prefers-color-scheme:dark/);
});

/** 仅模拟控制台用到的 DOM；执行返回给浏览器的真实脚本，不连接服务。 */
class ElementStub {
  children: (ElementStub | string)[] = [];
  textContent = "";
  value = "";
  hidden = false;
  disabled = false;
  checked = true;
  opened = false;
  dataset = {};
  onclick!: () => Promise<void>;
  onchange!: () => void;
  oninput!: () => void;
  append(...items: (ElementStub | string)[]) { this.children.push(...items); }
  replaceChildren(...items: ElementStub[]) { this.children = items; }
  closest() { return { tHead: { rows: [{ cells: Array(8).fill({ textContent: "列名" }) }] } }; }
  showModal() { this.opened = true; }
  get text(): string {
    return this.textContent + this.children.map(child => typeof child === "string" ? child : child.text).join(" ");
  }
}

test("按在线实例汇总，区分空和不可查，截断不减计数，失败标旧并保留上次快照", async () => {
  const nodes = Object.fromEntries(Array.from(adminPage().matchAll(/id="([^"]+)"/g), ([, id]) => [id, new ElementStub()]));
  const sampledAt = Date.now();
  const instance = {
    id:"proc-1", name:"<em>示例</em>", version:"1", startedAt:sampledAt - 60000, sampledAt, uptimeSec:60, online:true,
    active:2, capacity:4, modelActive:1, toolActive:0, cpuPercent:null, rssBytes:1048576, heapUsedBytes:0, heapTotalBytes:0,
    loopDelayMs:null, redisReady:true, redisLatencyMs:0, truncated:true,
    tasks:[{ runId:"run-a", phase:"MODEL", startedAt:sampledAt - 3000, extra:"不应展示" }],
  };
  let data: unknown = { sampledAt, partial:false, stages:{ RUNNING:3 }, instances:[instance, { ...instance, id:"proc-2", online:false }] };
  let status = 200;
  const paths: string[] = [];
  let tick!: () => void;
  await runInNewContext(adminScript(), {
    document:{ createElement:() => new ElementStub(), getElementById:(id: string) => nodes[id], addEventListener() {} },
    AbortController, setTimeout, clearTimeout, setInterval(fn: () => void) { tick = fn; },
    async fetch(path: string) { paths.push(path); return { ok:status === 200, status, json:async () => data }; },
  });
  assert.deepEqual(paths, ["/admin/api/snapshot"]);
  assert.ok(nodes.metrics.text.includes("2 / 4"));
  assert.match(nodes.instances.text, /未采集.*离线 · 陈旧/);
  assert.match(nodes.stages.text, /运行中 · 3/);
  assert.match(nodes.tasksNote.text, /1 条.*截断/);
  assert.match(nodes.tasks.text, /run-a.*模型请求.*3秒/);
  const [row] = nodes.tasks.children as ElementStub[];
  const [cell] = row.children as ElementStub[];
  await (cell.children[0] as ElementStub).onclick();
  assert.ok(nodes.detail.opened);
  assert.match(nodes.facts.text, /run-a.*proc-1/);
  assert.ok(nodes.facts.text.includes(instance.name));
  assert.doesNotMatch(nodes.facts.text, /不应展示/);
  nodes.auto.checked = false;
  nodes.auto.onchange();
  tick();
  assert.equal(paths.length, 1);
  status = 503;
  await nodes.refresh.onclick();
  assert.match(nodes.status.text, /503.*快照已陈旧/);
  assert.match(nodes.tasks.text, /run-a/);
  status = 200;
  data = { sampledAt, partial:true, stages:null, instances:[] };
  await nodes.refresh.onclick();
  assert.match(nodes.status.text, /数据不完整/);
  assert.match(nodes.stages.text, /不可用/);
  assert.doesNotMatch(nodes.metrics.text, /0/);
  data = { sampledAt, partial:false, stages:{}, instances:[] };
  await nodes.refresh.onclick();
  assert.match(nodes.stages.text, /暂无未终结任务/);
  data = {};
  await nodes.refresh.onclick();
  assert.match(nodes.status.text, /格式异常.*陈旧/);
});

test("本地组合筛选和翻页不重复请求，刷新后保留页码和暂缺实例选择", async () => {
  const nodes = Object.fromEntries(Array.from(adminPage().matchAll(/id="([^"]+)"/g), ([, id]) => [id, new ElementStub()]));
  const sampledAt = Date.now();
  const instance = {
    id:"first", name:"示例", version:"1", startedAt:sampledAt, sampledAt, uptimeSec:0, online:true,
    active:52, capacity:64, modelActive:26, toolActive:26, cpuPercent:0, rssBytes:0, heapUsedBytes:0, heapTotalBytes:0,
    loopDelayMs:0, redisReady:true, redisLatencyMs:0, truncated:false,
    tasks:Array.from({ length:52 }, (_, i) => ({ runId:"Run-" + i, phase:i % 2 ? "MODEL" : "TOOL", startedAt:sampledAt })),
  };
  const data = { sampledAt, partial:false, stages:{}, instances:[instance, { ...instance, id:"second" }] };
  let calls = 0;
  await runInNewContext(adminScript(), {
    document:{ createElement:() => new ElementStub(), getElementById:(id: string) => nodes[id], addEventListener() {} },
    AbortController, setTimeout, clearTimeout, setInterval() {},
    async fetch() { calls++; return { ok:true, json:async () => data }; },
  });
  assert.equal(nodes.tasks.children.length, 25);
  assert.match(nodes.pageInfo.text, /第 1 .* 5 页/);
  nodes.instanceFilter.value = "first";
  nodes.instanceFilter.onchange();
  nodes.phaseFilter.value = "MODEL";
  nodes.phaseFilter.onchange();
  await nodes.next.onclick();
  assert.match(nodes.tasks.text, /Run-51/);
  assert.equal(nodes.tasks.children.length, 1);
  assert.ok(nodes.next.disabled);
  assert.equal(calls, 1);
  await nodes.refresh.onclick();
  assert.match(nodes.pageInfo.text, /第 2 .* 2 页/);
  nodes.runFilter.value = "run-1";
  nodes.runFilter.oninput();
  assert.equal(nodes.tasks.children.length, 6);
  assert.ok(nodes.pager.hidden);
  instance.online = false;
  await nodes.refresh.onclick();
  assert.match(nodes.tasks.text, /无匹配/);
  assert.match(nodes.instanceFilter.text, /不在在线列表/);
  assert.equal(nodes.instanceFilter.value, "first");
  instance.online = true;
  await nodes.refresh.onclick();
  assert.equal(nodes.tasks.children.length, 6);
  await nodes.clear.onclick();
  assert.equal(nodes.tasks.children.length, 25);
  assert.equal(calls, 4);
});
