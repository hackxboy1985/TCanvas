/** 独立只读监控页：静态资源均使用受保护的同源路径，不嵌入凭据和快照。 */
export function adminPage(): string {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent 服务监控 · 后台长任务</title>
<link rel="stylesheet" href="/admin/app.css"><script defer src="/admin/app.js"></script>
</head><body><main>
<header><div><h1>Agent 服务监控</h1><p>后台长任务 · 只读</p></div>
  <div class="actions"><label><input id="auto" type="checkbox" checked> 自动刷新 <span id="period"></span></label>
  <button id="refresh" type="button">立即刷新</button></div>
</header>
<noscript>请启用 JavaScript 查看监控快照。</noscript>
<p id="status" role="status">正在读取快照…</p>
<div id="content" hidden>
  <section class="overview" aria-label="在线实例总览"><dl id="metrics"></dl></section>
  <section><div class="heading"><h2>任务分布</h2><p>共享队列 · 未终结任务</p></div><div id="stages"></div></section>
  <section><div class="heading"><h2>服务实例</h2><p>CPU 单核为 100% · 离线实例仅展示最后采样，不计入总览</p></div>
    <div class="scroll"><table aria-label="服务实例"><thead><tr>
      <th>实例 / 版本</th><th>状态 / 采样时间</th><th>占用 / 容量</th><th>模型 / 工具</th>
      <th>CPU / 循环延迟</th><th>常驻内存 / 堆占用与总量</th><th>Redis / 延迟</th><th>运行时长 / 启动时间</th>
    </tr></thead><tbody id="instances"></tbody></table></div>
  </section>
  <section><div class="heading"><h2>活动任务</h2><p id="tasksNote"></p></div>
    <div class="filters" role="search" aria-label="筛选活动任务">
      <select id="instanceFilter" aria-label="按实例筛选"></select>
      <select id="phaseFilter" aria-label="按阶段筛选"><option value="">全部阶段</option></select>
      <input type="search" id="runFilter" placeholder="搜索运行 ID" aria-label="按运行 ID 筛选" autocomplete="off">
      <button id="clear" type="button">清除筛选</button>
    </div>
    <div class="scroll"><table aria-label="活动任务"><thead><tr>
      <th>运行 ID · 查看详情</th><th>所在实例</th><th>当前阶段</th><th>调度开始</th><th>已占用</th>
    </tr></thead><tbody id="tasks"></tbody></table></div>
    <nav id="pager" aria-label="活动任务翻页" hidden><button id="prev" type="button">上一页</button>
      <span id="pageInfo" aria-live="polite"></span><button id="next" type="button">下一页</button></nav>
  </section>
</div>
<dialog id="detail" aria-labelledby="detailTitle"><div class="heading"><h2 id="detailTitle">任务详情 · 打开时快照</h2>
  <form method="dialog"><button autofocus>关闭</button></form></div><dl id="facts"></dl></dialog>
</main></body></html>`;
}

/** 响应系统配色；窄屏将表头映射到每个单元格，长标识符可折行。 */
export function adminStyle(): string {
  return `
:root{color-scheme:light dark;--bg:#f5f5f7;--panel:white;--text:#1d1d1f;--note:#55565e;--rule:#e5e5ea;--link:#06c}
@media(prefers-color-scheme:dark){:root{--bg:#0f1117;--panel:#272729;--text:#fafafc;--note:#c9cdd4;--rule:#404047;--link:#2997ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
main{width:min(94%,1440px);margin:32px auto}
header,.heading,.actions,label{display:flex;align-items:center;justify-content:space-between;gap:8px 20px;flex-wrap:wrap}
h1,h2,dl,dd,p{margin:0}h1{font-size:clamp(28px,3vw,40px);line-height:1.14;margin-bottom:6px}h2{font-size:21px}
p,small,th,dt{color:var(--note)}small{display:block;margin-top:3px;font-size:12px}
.actions label{cursor:pointer;gap:6px;min-height:44px}input{width:17px;height:17px;accent-color:#0071e3}
button{border:0;background:#0071e3;color:white;cursor:pointer;font:inherit;font-weight:600;padding:8px 18px;border-radius:980px;min-height:44px}
button:hover{filter:brightness(1.1)}button:disabled{cursor:wait;background:var(--note);color:var(--panel)}
:focus-visible{outline:2px solid var(--link);outline-offset:2px}
#status{margin:16px 0}#status.warn{padding:10px 14px;background:var(--text);color:var(--panel);font-weight:600}
section,dialog{background:var(--panel);color:var(--text);border:0;border-radius:12px;padding:20px 24px;margin-bottom:16px}
.heading{margin-bottom:14px}.overview{background:#1d1d1f;color:white;--note:#c9cdd4}
#metrics,#stages{display:grid;gap:18px;grid-template-columns:repeat(5,minmax(0,1fr))}
#metrics dd{font-size:clamp(22px,2.5vw,34px);font-weight:600;letter-spacing:-.5px}
#stages>p{grid-column:1/-1}progress{display:block;width:100%;height:10px;accent-color:var(--text)}
.filters{display:grid;grid-template-columns:2fr 1fr 2fr auto;gap:10px;margin-bottom:14px}
.filters select,.filters input{width:100%;min-width:0;height:44px;border:1px solid var(--rule);border-radius:8px;background:var(--panel);color:var(--text);font:inherit;padding:0 10px}
.filters button,nav button{background:var(--bg);color:var(--link);font-weight:500;padding-inline:14px}
nav:not([hidden]){display:flex;justify-content:flex-end;align-items:center;gap:14px;margin-top:12px}
nav button:disabled{cursor:default;background:transparent;color:var(--note)}
.online,.offline,.phase{font-weight:600}.online::before,.offline::before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:7px;background:currentColor}
.offline{color:var(--note)}.offline::before{background:transparent;box-shadow:inset 0 0 0 1.5px currentColor}
.capacity progress{margin-top:5px;min-width:70px}.phase{border-left:3px solid var(--rule);padding-left:8px}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left}
th,td{padding:12px 10px;vertical-align:top;white-space:nowrap}th{font-weight:500;background:var(--bg)}td{border-bottom:1px solid var(--rule)}
tr:last-child td{border:0}tbody tr:hover{background:var(--bg)}
.id,.link{overflow-wrap:anywhere;white-space:normal;max-width:23em;font:13px/1.5 ui-monospace,monospace}
.link{color:var(--link);text-align:left;background:none;padding:0;min-height:0;border-radius:0}.link:hover{text-decoration:underline}
dialog{margin:auto;width:min(94%,500px)}dialog::backdrop{background:rgba(0,0,0,.55)}
#facts{display:grid;grid-template-columns:auto 1fr;gap:12px 20px;overflow-wrap:anywhere}
@media(max-width:1024px){
  .filters{grid-template-columns:repeat(2,minmax(0,1fr))}nav:not([hidden]){justify-content:center;flex-wrap:wrap}
  #metrics,#stages{grid-template-columns:repeat(3,minmax(0,1fr))}
  table,tbody{display:block}thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
  tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;padding:14px 0;border-top:1px solid var(--rule)}
  td{padding:0;border:0;white-space:normal;overflow-wrap:anywhere}td:first-child{grid-column:1/-1}
  td::before{display:block;content:attr(data-label);color:var(--note);font-size:12px;margin-bottom:2px}
  .id,.link{max-width:none}.link{min-height:44px}
}
@media(max-width:640px){main{margin:18px auto}section,dialog{padding:16px}#metrics,#stages{grid-template-columns:repeat(2,minmax(0,1fr))}.actions{width:100%;gap:8px}}
@media(max-width:360px){tr,#metrics,#stages,.filters{grid-template-columns:1fr}}`;
}

/** 独立浏览器脚本。只渲染约定字段，快照字符串只能成为文本节点。 */
export function adminScript(): string {
  return `"use strict";
const REFRESH_MS = 5000;
const STALE_MS = REFRESH_MS * 3;
const byId = id => document.getElementById(id);
const refresh = byId("refresh"), auto = byId("auto"), statusLine = byId("status");
const names = new Map(Object.entries({
  READY:"就绪", RUNNING:"运行中", WAITING:"等待任务", WAITING_TIMER:"等待定时唤醒", WAITING_USER:"等待用户", UNKNOWN:"状态未知",
  ADVANCING:"推进中", MODEL:"模型请求", TOOL:"工具请求", EXECUTING:"执行中", VERIFYING:"验收中",
  CHECKING:"检查中", REGISTERING:"注册中", STOPPING:"停止中"
}));
const clock = new Intl.DateTimeFormat("zh-CN", {dateStyle:"short",timeStyle:"medium",hour12:false});
const time = ms => clock.format(ms);
const unit = (value, suffix) => value == null ? "未采集" : Number(value.toFixed(2)) + suffix;
const memory = bytes => unit(bytes / 1048576, " MiB");
function duration(seconds) {
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
  return (hours ? hours + "时" : "") + (hours || minutes ? minutes + "分" : "") + Math.floor(seconds % 60) + "秒";
}
function node(tag, text, css) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (css) el.className = css;
  return el;
}
function pair(title, extra) {
  const cell = node("div", title);
  cell.append(node("small", extra));
  return cell;
}
function row(body, values) {
  const tr = node("tr"), headings = body.closest("table").tHead.rows[0].cells;
  values.forEach((value, index) => {
    const td = node("td");
    td.dataset.label = headings[index].textContent;
    td.append(value);
    tr.append(td);
  });
  return tr;
}
function empty(body, message) {
  const tr = node("tr"), td = node("td", message);
  td.colSpan = body.closest("table").tHead.rows[0].cells.length;
  tr.append(td);
  return tr;
}

// 总览使用在线实例上报的完整计数；队列分布只读取共享统计。
function overview(online, total, partial) {
  const sum = key => online.reduce((count, item) => count + item[key], 0);
  const metrics = [[partial ? "在线 / 已获取实例" : "在线 / 全部实例",online.length + " / " + total], ["占用 / 总槽位",sum("active") + " / " + sum("capacity")],
    ["在途模型请求",sum("modelActive")], ["在途工具请求",sum("toolActive")],
    ["Redis 就绪 / 在线",online.filter(item => item.redisReady).length + " / " + online.length]];
  return metrics.map(([label, value], index) => {
    const block = node("div");
    const unavailable = index ? !online.length : !total && partial;
    block.append(node("dt", label), node("dd", unavailable ? "—" : value));
    return block;
  });
}
function distribution(stages) {
  if (stages === null) return [node("p", "队列统计不可用")];
  const entries = Object.entries(stages).filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return [node("p", "暂无未终结任务")];
  const total = entries.reduce((sum, entry) => sum + entry[1], 0);
  return entries.map(([stage, count]) => {
    const label = node("label", (names.get(stage) || stage) + " · " + count);
    const bar = node("progress");
    bar.max = total;
    bar.value = count;
    label.append(bar);
    return label;
  });
}
function instanceRow(body, item) {
  const identity = pair(item.name + " · " + item.version, item.id);
  identity.className = "id";
  const state = pair(item.online ? "在线" : "离线 · 陈旧", time(item.sampledAt));
  state.className = item.online ? "online" : "offline";
  const capacity = node("label", item.active + " / " + item.capacity, "capacity");
  if (item.capacity > 0) {
    const bar = node("progress");
    bar.max = item.capacity;
    bar.value = item.active;
    capacity.append(bar);
  }
  if (item.truncated) capacity.append(node("small", "明细已截断"));
  return row(body, [identity, state, capacity, item.modelActive + " / " + item.toolActive,
    pair(unit(item.cpuPercent, "%"), unit(item.loopDelayMs, " ms")),
    pair(memory(item.rssBytes), memory(item.heapUsedBytes) + " / " + memory(item.heapTotalBytes)),
    pair(item.redisReady ? "就绪" : "未就绪", unit(item.redisLatencyMs, " ms")),
    pair(duration(item.uptimeSec), time(item.startedAt))]);
}

// 详情固定在打开时的采样点，避免刷新后展示另一次调度的状态。
function taskRow(body, item, task) {
  const open = node("button", task.runId, "link");
  const phase = names.get(task.phase) || task.phase;
  const elapsed = duration(Math.max(0, item.sampledAt - task.startedAt) / 1000);
  open.onclick = () => {
    const facts = [["运行 ID",task.runId], ["当前阶段",phase], ["调度开始",time(task.startedAt)], ["已占用",elapsed],
      ["实例",item.name], ["进程 ID",item.id], ["版本",item.version], ["实例采样",time(item.sampledAt)]];
    byId("facts").replaceChildren(...facts.flatMap(([label,value]) => [node("dt",label),node("dd",value)]));
    byId("detail").showModal();
  };
  return row(body, [open, pair(item.name, item.id.slice(0,8)), node("span", phase, "phase"), time(task.startedAt), elapsed]);
}

// 仅在当前快照内筛选；离开在线列表的实例保留已选项，不静默切回全部实例。
const instanceFilter = byId("instanceFilter"), phaseFilter = byId("phaseFilter"), runFilter = byId("runFilter");
const PAGE_SIZE = 25;
let page = 1;
function option(value, label) {
  const item = node("option", label);
  item.value = value;
  return item;
}
for (const phase of ["ADVANCING","MODEL","TOOL","EXECUTING","VERIFYING","CHECKING","REGISTERING","STOPPING"]) {
  phaseFilter.append(option(phase, names.get(phase)));
}
function updateInstances(online) {
  const selected = instanceFilter.value;
  const choices = online.map(item => option(item.id, item.name + " · " + item.id.slice(0,8)));
  if (selected && !online.some(item => item.id === selected)) choices.push(option(selected, "不在在线列表 · " + selected.slice(0,8)));
  instanceFilter.replaceChildren(option("", "全部在线实例"), ...choices);
  instanceFilter.value = selected;
}

// 先筛选、再分页，仅为可见页创建 DOM；刷新时仅在页数缩减时收回越界页。
function renderTasks(data) {
  const tasks = byId("tasks"), query = runFilter.value.trim().toLowerCase();
  const online = data.instances.filter(item => item.online && (!instanceFilter.value || item.id === instanceFilter.value));
  const truncated = online.filter(item => item.truncated).length;
  const matches = [];
  for (const item of online) {
    for (const task of item.tasks) {
      if (phaseFilter.value && phaseFilter.value !== task.phase) continue;
      if (query && !task.runId.toLowerCase().includes(query)) continue;
      matches.push({item, task});
    }
  }
  const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  page = Math.min(pages, Math.max(1, page));
  const rows = matches.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(({item, task}) => taskRow(tasks, item, task));
  const filtered = query || instanceFilter.value || phaseFilter.value;
  const message = filtered ? "已获取的明细中无匹配任务" : data.partial || truncated ? "未取得活动任务明细" : "暂无在线实例占槽任务";
  tasks.replaceChildren(...(rows.length ? rows : [empty(tasks, message)]));
  byId("tasksNote").textContent = "仅在线实例 · " + (filtered ? "已获取明细中匹配 " : "已获取明细 ") + matches.length + " 条" +
    (truncated ? " · " + truncated + " 个实例明细已截断，总览计数未截断" : "");
  byId("pager").hidden = pages === 1;
  byId("pageInfo").textContent = "第 " + page + " / " + pages + " 页";
  byId("prev").disabled = page === 1;
  byId("next").disabled = page === pages;
}
function changePage(next) {
  page = next;
  if (snapshot) renderTasks(snapshot);
}
instanceFilter.onchange = phaseFilter.onchange = runFilter.oninput = () => changePage(1);
byId("clear").onclick = () => {
  instanceFilter.value = phaseFilter.value = runFilter.value = "";
  changePage(1);
};
byId("prev").onclick = () => changePage(page - 1);
byId("next").onclick = () => changePage(page + 1);

function render(data) {
  const all = data.instances, online = all.filter(item => item.online);
  const instances = byId("instances");
  const metrics = overview(online, all.length, data.partial), stages = distribution(data.stages);
  const rows = all.map(item => instanceRow(instances, item));
  updateInstances(online);
  renderTasks(data);
  byId("metrics").replaceChildren(...metrics);
  byId("stages").replaceChildren(...stages);
  instances.replaceChildren(...(rows.length ? rows : [empty(instances, "快照未返回实例")]));
  byId("content").hidden = false;
}

// 请求串行，失败保留上一份快照并显式标旧。切到后台暂停轮询。
let snapshot = null, failure = "";
function updateStatus() {
  const stale = snapshot && Date.now() - snapshot.sampledAt > STALE_MS;
  const messages = [];
  if (failure) messages.push(failure);
  if (snapshot) {
    if (failure || stale) messages.push("快照已陈旧");
    if (snapshot.partial) messages.push("数据不完整，仅展示已获取部分");
    messages.push("快照采样 " + time(snapshot.sampledAt));
  }
  if (!auto.checked) messages.push("自动刷新已暂停");
  statusLine.className = failure || stale || snapshot?.partial ? "warn" : "";
  statusLine.textContent = messages.join(" · ") || "正在读取快照…";
}
async function load() {
  if (refresh.disabled) return;
  refresh.disabled = true;
  refresh.textContent = "刷新中…";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REFRESH_MS * 2);
  let reason = "无法连接监控服务";
  try {
    const response = await fetch("/admin/api/snapshot", {cache:"no-store", mode:"same-origin", redirect:"error", signal:controller.signal});
    if (!response.ok) {
      reason = "读取失败（HTTP " + response.status + "）";
      return;
    }
    reason = "监控快照格式异常";
    const data = await response.json();
    if (!Number.isFinite(data.sampledAt) || typeof data.partial !== "boolean" || !Array.isArray(data.instances) ||
        data.instances.some(item => typeof item.online !== "boolean" || !Array.isArray(item.tasks) ||
          item.tasks.some(task => typeof task.runId !== "string" || typeof task.phase !== "string" || !Number.isFinite(task.startedAt)) ||
          ![item.active,item.capacity,item.modelActive,item.toolActive,item.sampledAt,item.startedAt,item.uptimeSec,
            item.rssBytes,item.heapUsedBytes,item.heapTotalBytes].every(Number.isFinite)) ||
        (data.stages !== null && (!data.stages || typeof data.stages !== "object" || Array.isArray(data.stages) ||
        Object.values(data.stages).some(count => !Number.isSafeInteger(count) || count < 0)))) return;
    render(data);
    snapshot = data;
    reason = "";
  } catch {
    if (controller.signal.aborted) reason = "监控请求超时";
  } finally {
    clearTimeout(timeout);
    failure = reason;
    refresh.disabled = false;
    refresh.textContent = "立即刷新";
    updateStatus();
  }
}
function tick() {
  if (!document.hidden && auto.checked) load();
  updateStatus();
}
byId("period").textContent = "（" + REFRESH_MS / 1000 + " 秒）";
refresh.onclick = load;
auto.onchange = tick;
document.addEventListener("visibilitychange", tick);
setInterval(tick, REFRESH_MS);
load();`;
}
