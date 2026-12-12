const $ = id => document.getElementById(id);
let selected = new URLSearchParams(location.search).get("run") || undefined;
let allRuns = [];
let sending = false;
const statusLabels = { completed: "已完成", failed: "失败", running: "运行中", interrupted: "已中断" };
const reportLabels = { hypothesis: "形成待验证假设", no_anomaly: "当前未发现异常", insufficient_evidence: "证据不足" };
async function api(path, method = "GET", body) {
  const response = await fetch("/api/operations" + path, {
    method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error("请求失败 " + response.status);
  return response.json();
}
function node(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}
function table(headers, rows) {
  const wrapper = node("div", "");
  wrapper.className = "table";
  const result = document.createElement("table");
  const head = result.createTHead().insertRow();
  for (const title of headers) head.append(node("th", title));
  for (const values of rows) {
    const row = result.insertRow();
    for (const value of values) row.append(node("td", value));
  }
  wrapper.append(result);
  return wrapper;
}
function showError(error) { $("notice").textContent = error.message; }
async function showRun(id) {
  selected = id;
  const run = await api("/runs/" + id);
  const detail = $("detail");
  detail.replaceChildren(node("h2", statusLabels[run.status] + " · " + run.account));
  detail.append(node("p", (run.source === "chat" ? "聊天入口" : "告警入口") + " · " + new Date(run.startedAt).toLocaleString() + " · 模拟数据"));
  const report = run.result?.rca_report;
  if (report) {
    detail.append(node("h2", reportLabels[report.status]));
    detail.append(table(["证据", "工具 / 账号", "观测事实", "采集时间"],
      report.facts.map(fact => [fact.id, fact.tool + " / " + fact.scope, fact.observation, new Date(fact.collectedAt).toLocaleTimeString()])));
    detail.append(node("h2", "根因假设"));
    detail.append(node("pre", report.hypotheses.map(item => item.explanation + " [" + item.evidenceIds.join(", ") + "]\n" + item.limitations.join("\n")).join("\n\n") || "尚未形成有证据支持的根因假设"));
    detail.append(node("h2", "缺失证据与验证步骤"));
    detail.append(node("pre", [...report.missingEvidence, ...report.nextSteps].join("\n")));
  }
  if (run.error) detail.append(node("p", run.error));
  detail.append(node("h2", "执行轨迹"));
  detail.append(table(["步骤", "状态", "耗时", "详情"], run.events.map(event =>
    [event.step, event.status, event.durationMs == null ? "—" : event.durationMs.toFixed(1) + " ms", event.detail])));
  const feedback = node("div", "");
  feedback.className = "feedback";
  for (const [label, value] of [["有帮助", "helpful"], ["需改进", "unhelpful"]]) {
    const button = node("button", label + (run.feedback === value ? " ✓" : ""));
    button.onclick = async () => {
      try { await api("/runs/" + id + "/feedback", "PUT", { value }); await refresh(); }
      catch (error) { showError(error); }
    };
    feedback.append(button);
  }
  detail.append(feedback);
}
function listRuns() {
  $("runs").replaceChildren();
  const runs = allRuns.filter(run => !$("filter").value || run.status === $("filter").value);
  if (!runs.length) $("runs").append(node("p", "暂无符合条件的任务，请选择模拟场景运行。"));
  for (const run of runs) {
    const button = node("button", statusLabels[run.status] + " · " + run.account + "\n" + run.scenario);
    if (run.id === selected) button.className = "selected";
    button.onclick = () => showRun(run.id).then(listRuns).catch(showError);
    $("runs").append(button);
  }
}
async function refresh() {
  const [metrics, runs] = await Promise.all([api("/metrics"), api("/runs")]);
  allRuns = runs;
  $("metrics").replaceChildren();
  for (const [label, value] of [
    ["任务数", metrics.total],
    ["执行成功率", metrics.successRate == null ? "—" : (metrics.successRate * 100).toFixed(1) + "%"],
    ["平均耗时", metrics.averageMs == null ? "—" : metrics.averageMs.toFixed(1) + " ms"],
    ["P95 耗时", metrics.p95Ms == null ? "—" : metrics.p95Ms.toFixed(1) + " ms"],
    ["工具失败", metrics.toolFailures], ["证据不足", metrics.insufficientEvidence],
    ["有帮助反馈", metrics.helpful], ["Token / 成本", "未采集"],
  ]) {
    const metric = node("div", label);
    metric.className = "metric"; metric.append(node("strong", value)); $("metrics").append(metric);
  }
  listRuns();
  if (selected) await showRun(selected);
}
$("run-form").onsubmit = async event => {
  event.preventDefault();
  if (sending) return;
  sending = true; $("execute").disabled = true; $("notice").textContent = "共享 Agent 正在采集模拟证据…";
  try {
    const input = Object.fromEntries(new FormData(event.target));
    const run = await api("/runs", "POST", input);
    selected = run.id;
    await refresh();
    $("notice").textContent = "任务" + statusLabels[run.status] + "。执行成功表示完成调查，根因结论请查看证据报告。";
  } catch (error) { showError(error); }
  finally { sending = false; $("execute").disabled = false; }
};
$("filter").onchange = listRuns;
$("refresh").onclick = () => refresh().catch(showError);
refresh().catch(showError);
