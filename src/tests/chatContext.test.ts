import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../app/createApp.js";

afterEach(() => vi.unstubAllEnvs());
async function fixture(test: (ask: (message: string, conversation?: string, user?: string, permissions?: string) => Promise<any>) => Promise<void>) {
  vi.stubEnv("MODEL_PROVIDER", "mock");
  const server = createApp().listen(0), address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  const ask = async (message: string, conversation = "follow-up", user = "context-user", permissions?: string) => {
    const response = await fetch("http://127.0.0.1:" + address.port + "/api/agent/chat", { method: "POST", headers: { "Content-Type": "application/json", "x-user-id": user, ...(permissions ? { "x-module-permissions": permissions } : {}) }, body: JSON.stringify({ channel: "platform", message, conversation_id: conversation, request_id: crypto.randomUUID() }) });
    return { ...(await response.json()), status: response.status };
  };
  try { await test(ask); } finally { server.closeAllConnections(); server.close(); }
}
it("continues logs with the current account, workload, namespace and time window", () => fixture(async ask => {
  const initial = await ask("prd 查询 render-worker 命名空间 render 的状态，最近30分钟");
  expect(initial.context.workload).toBe("render-worker");
  const logs = await ask("继续查日志");
  expect(logs.tool_calls.map((call: {name:string}) => call.name)).toEqual(["query_logs"]);
  expect(logs.context.accounts).toEqual(["wallpaper-prd"]);
  expect(logs.context.logMinutes).toBe(30);
  const rows = logs.tool_calls[0].result.data.snapshots[0].items;
  expect(rows).toHaveLength(4); expect(rows.every((row: {account:string;pod:string;namespace:string}) => row.account === "wallpaper-prd" && row.pod.startsWith("render-worker-") && row.namespace === "render")).toBe(true);
  expect(logs.answer).toContain("WARN 2 条");
}));
it("carries the selected Pod, never replacing it with other cluster logs", () => fixture(async ask => {
  await ask("prd Pod render-worker-7 状态");
  const result = await ask("继续查日志");
  expect(result.context.pod).toBe("render-worker-7");
  expect(result.tool_calls[0].result.data.snapshots[0].items.every((row: {pod:string}) => row.pod === "render-worker-7")).toBe(true);
}));
it("compares current and previous months while preserving service and account across several turns", () => fixture(async ask => {
  await ask("prd EC2 本月费用");
  const compared = await ask("对比上月");
  const row = compared.tool_calls[0].result.data.snapshots[0].items[0];
  expect(row.current).toBe(2194.8); expect(row.previous).toBe(1850); expect(row.service).toBe("EC2");
  expect(row.delta).toBe(344.8); expect(row.changePercent).toBe(18.64);
  expect(compared.context.service).toBe("EC2"); expect(compared.context.comparePrevious).toBe(true);
  const current = await ask("本月呢");
  expect(current.context.period).toBe("current"); expect(current.context.service).toBe("EC2");
  const again = await ask("对比上月"); expect(again.tool_calls[0].result.data.snapshots[0].items[0].previous).toBe(1850);
}));
it("compares both accounts separately and retains account boundaries", () => fixture(async ask => {
  await ask("两个账号费用");
  const result = await ask("对比上月");
  const rows = result.tool_calls[0].result.data.snapshots.map((snapshot: {items:unknown[]}) => snapshot.items[0]);
  expect(rows).toHaveLength(2); expect(rows[0].current).toBeCloseTo(3427.2); expect(rows[0].previous).toBe(2974);
  expect(rows[1].current).toBeCloseTo(786.7); expect(rows[1].previous).toBe(767);
}));
it("asks for account then resource before a fresh log query and resumes the original intent", () => fixture(async ask => {
  expect((await ask("继续查日志")).needs_clarification).toBe(true);
  const account = await ask("生产"); expect(account.needs_clarification).toBe(true); expect(account.tool_calls).toEqual([]);
  const resource = await ask("render-worker");
  expect(resource.needs_clarification).not.toBe(true); expect(resource.tool_calls[0].name).toBe("query_logs");
  expect(resource.context.accounts).toEqual(["wallpaper-prd"]);
}));
it("does not fabricate previous-month log data and clarifies which metric to compare", () => fixture(async ask => {
  await ask("prd render-worker 状态"); await ask("继续查日志");
  const ambiguous = await ask("对比上月"); expect(ambiguous.needs_clarification).toBe(true); expect(ambiguous.tool_calls).toEqual([]);
  const answered = await ask("费用"); expect(answered.context.comparePrevious).toBe(true); expect(answered.tool_calls[0].name).toBe("query_service_cost");
}));
it("rebases cluster scope when the account changes and preserves the workload", () => fixture(async ask => {
  await ask("prd render-prd 集群 render-worker 状态");
  const result = await ask("切换到 stg 继续查日志");
  expect(result.context.accounts).toEqual(["wallpaper-stg"]); expect(result.context.cluster).not.toBe("render-prd");
  expect(result.tool_calls[0].result.data.snapshots[0].items.every((row: {cluster:string;pod:string}) => row.cluster === "render-stg" && row.pod.startsWith("render-worker-"))).toBe(true);
}));
it("asks when a resource does not exist and allows a corrected name", () => fixture(async ask => {
  const bad = await ask("prd 集群 ghost 状态"); expect(bad.needs_clarification).toBe(true); expect(bad.tool_calls).toEqual([]);
  const valid = await ask("render-prd"); expect(valid.needs_clarification).not.toBe(true); expect(valid.context.cluster).toBe("render-prd");
  const pod = await ask("prd Pod absent-pod"); expect(pod.needs_clarification).toBe(true); expect(pod.tool_calls).toEqual([]);
}));
it("changes topic without accidentally resuming an old pending write", () => fixture(async ask => {
  const pending = await ask("prd WAF 封禁"); expect(pending.needs_clarification).toBe(true);
  const costs = await ask("先查询费用"); expect(costs.change).toBeUndefined(); expect(costs.tool_calls[0].name).toBe("query_service_cost");
  const follow = await ask("对比上月"); expect(follow.change).toBeUndefined(); expect(follow.context.comparePrevious).toBe(true);
}));
it("cancels pending clarification and does not carry the write action forward", () => fixture(async ask => {
  await ask("prd WAF 封禁");
  const canceled = await ask("取消"); expect(canceled.change).toBeUndefined(); expect(canceled.context.accounts).toEqual([]);
  const next = await ask("查询 stg 集群"); expect(next.change).toBeUndefined(); expect(next.context.accounts).toEqual(["wallpaper-stg"]);
}));
it("rechecks permissions and isolates context between users and conversations", () => fixture(async ask => {
  await ask("prd render-worker 状态", "private", "alice");
  expect((await ask("继续查日志", "private", "bob")).needs_clarification).toBe(true);
  expect((await ask("继续查日志", "other", "alice")).needs_clarification).toBe(true);
  expect((await ask("继续查日志", "private", "alice", "EKS")).status).toBe(403);
}));
it("updates log time ranges after a correction and treats empty evidence honestly", () => fixture(async ask => {
  expect((await ask("prd render-worker 日志 最近50小时")).needs_clarification).toBe(true);
  const corrected = await ask("最近1小时"); expect(corrected.context.logMinutes).toBe(60); expect(corrected.tool_calls[0].name).toBe("query_logs");
  const empty = await ask("最近1分钟"); expect(empty.tool_calls[0].result.data.snapshots[0].items).toEqual([]); expect(empty.answer).toContain("不能由此认定没有故障");
}));
it("retains comparison context for a bare continuation and understands common time expressions", () => fixture(async ask => {
  await ask("prd EC2 这个月费用"); await ask("对比上个月");
  const continued = await ask("继续"); expect(continued.context.comparePrevious).toBe(true); expect(continued.tool_calls[0].result.data.snapshots[0].summary.period).toBe("comparison");
  const previous = await ask("上月呢"); expect(previous.context.comparePrevious).toBe(false); expect(previous.context.period).toBe("previous");
}));
it("supports a natural-language log window and explicitly clears a previous Pod filter", () => fixture(async ask => {
  await ask("prd Pod render-worker-7 状态");
  const logs = await ask("继续查日志 最近一小时"); expect(logs.context.logMinutes).toBe(60); expect(logs.tool_calls[0].result.summary).toContain("工作负载日志");
  const all = await ask("查询所有 Pod 的日志"); expect(all.context.pod).toBeUndefined(); expect(all.context.workload).toBeUndefined();
  expect(new Set(all.tool_calls[0].result.data.snapshots[0].items.map((row: {pod:string}) => row.pod)).size).toBe(8);
}));
