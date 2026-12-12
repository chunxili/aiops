import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../app/createApp.js";
import { PlatformChat } from "../modules/chat.js";
import { ModuleStore } from "../modules/store.js";
import type { UserIdentity } from "../auth/identity.js";

afterEach(() => vi.unstubAllEnvs());
async function fixture(test: (base: string) => Promise<void>) {
  vi.stubEnv("MODEL_PROVIDER", "mock");
  const server = createApp().listen(0), address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  try { await test("http://127.0.0.1:" + address.port); } finally { server.close(); }
}
async function request(base: string, path: string, body?: unknown, user = "chat-user", permissions?: string) {
  return fetch(base + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", "x-user-id": user, ...(permissions ? { "x-module-permissions": permissions } : {}) }, body: body ? JSON.stringify(body) : undefined });
}
const input = (message: string, conversation = "chat", request = crypto.randomUUID()) => ({ channel: "platform" as const, message, conversation_id: conversation, request_id: request });
it("queries five domains across two accounts from the same snapshots as module pages", () => fixture(async base => {
  const response = await request(base, "/api/agent/chat", input("两个账号全面检查集群、AWS Health、费用、证书和 WAF"));
  expect(response.status).toBe(200); const data = await response.json();
  expect(data.tool_calls).toHaveLength(5); expect(data.accounts).toHaveLength(2); expect(data.change).toBeUndefined();
  const costs = data.tool_calls.find((call: {name: string}) => call.name === "query_service_cost").result.data.snapshots;
  expect(costs.reduce((sum: number, row: {summary: {total: number}}) => sum + row.summary.total, 0)).toBeCloseTo(4213.9);
  expect(costs.map((row: {queryAccount: string}) => row.queryAccount)).toEqual(["wallpaper-prd", "wallpaper-stg"]);
  const page = await (await request(base, "/api/modules/cost-explorer?account=wallpaper-prd")).json();
  expect(costs[0].summary.total).toBe(page.summary.total);
}));
it("clarifies missing accounts and retains the domain in a follow-up", () => fixture(async base => {
  expect((await (await request(base, "/api/agent/chat", input("费用多少", "clarify"))).json()).needs_clarification).toBe(true);
  const result = await (await request(base, "/api/agent/chat", input("测试", "clarify"))).json();
  expect(result.accounts).toEqual(["wallpaper-stg"]); expect(result.tool_calls[0].name).toBe("query_service_cost");
  const follow = await (await request(base, "/api/agent/chat", input("上月呢", "clarify"))).json();
  expect(follow.tool_calls[0].result.data.snapshots[0].summary.period).toBe("previous");
}));
it("treats WAF queries as read-only and requires both human approval and execution confirmation", () => fixture(async base => {
  const readonly = await (await request(base, "/api/agent/chat", input("查询 prd WAF 黑名单", "write"))).json();
  expect(readonly.change).toBeUndefined();
  const body = input("在 prd WAF 封禁 198.51.100.18", "write");
  const drafted = await (await request(base, "/api/agent/chat", body)).json();
  expect(drafted.change.status).toBe("pending_approval");
  expect((await (await request(base, "/api/agent/chat", body)).json()).change.id).toBe(drafted.change.id);
  const path = "/api/modules/changes/" + drafted.change.id;
  expect((await request(base, path + "/execute", { confirmation: true })).status).toBe(409);
  expect((await request(base, path + "/approve", {})).status).toBe(422);
  expect((await request(base, path + "/approve", { confirmation: true })).status).toBe(200);
  expect((await request(base, path + "/execute", { confirmation: true })).status).toBe(200);
  expect((await request(base, path + "/execute", { confirmation: true })).status).toBe(200);
  const page = await (await request(base, "/api/modules/waf?account=wallpaper-prd")).json();
  expect(page.blocks.filter((block: {cidr: string}) => block.cidr === "198.51.100.18/32")).toHaveLength(1);
}));
it("clarifies ambiguous writes then selects one account without executing", () => fixture(async base => {
  const first = await (await request(base, "/api/agent/chat", input("两个账号续期证书", "ambiguous"))).json();
  expect(first.needs_clarification).toBe(true); expect(first.change).toBeUndefined();
  const second = await (await request(base, "/api/agent/chat", input("测试", "ambiguous"))).json();
  expect(second.change.account).toBe("wallpaper-stg"); expect(second.change.status).toBe("pending_approval");
}));
it("enforces domain and delivery permissions, rejects invalid CIDR and isolates conversation owners", () => fixture(async base => {
  expect((await request(base, "/api/agent/chat", input("prd 费用"), "restricted", "EKS")).status).toBe(403);
  expect((await request(base, "/api/agent/chat", input("prd 续期证书"), "restricted", "Resource")).status).toBe(403);
  expect((await request(base, "/api/agent/chat", input("prd WAF 封禁 999.1.1.1"))).status).toBe(422);
  await request(base, "/api/agent/chat", input("prd 集群", "private"), "alice");
  expect((await (await request(base, "/api/agent/chat", input("继续查费用", "private"), "bob")).json()).needs_clarification).toBe(true);
}));
it("rechecks permissions on replay and refuses a mismatched explicit certificate", () => fixture(async base => {
  const body = input("prd 费用", "replay-permission");
  await request(base, "/api/agent/chat", body, "replay-user");
  expect((await request(base, "/api/agent/chat", body, "replay-user", "EKS")).status).toBe(403);
  const wrong = await (await request(base, "/api/agent/chat", input("prd 续期证书 other.example.com", "wrong-domain"))).json();
  expect(wrong.needs_clarification).toBe(true); expect(wrong.change).toBeUndefined();
  const logs = input("prd render-worker 日志", "log-replay");
  expect((await request(base, "/api/agent/chat", logs, "log-user")).status).toBe(200);
  expect((await request(base, "/api/agent/chat", logs, "log-user", "Log")).status).toBe(403);
}));
it("supports certificate lifecycle plans, rejection, and refuses unsupported changes", () => fixture(async base => {
  for (const operation of ["续期", "验证", "部署"]) {
    const draft = await (await request(base, "/api/agent/chat", input("stg " + operation + "证书", "cert"))).json();
    const path = "/api/modules/changes/" + draft.change.id;
    await request(base, path + "/approve", { confirmation: true });
    expect((await request(base, path + "/execute", { confirmation: true })).status).toBe(200);
  }
  const draft = await (await request(base, "/api/agent/chat", input("stg WAF 封禁 192.0.2.8", "reject"))).json();
  const path = "/api/modules/changes/" + draft.change.id;
  await request(base, path + "/reject", { confirmation: true });
  expect((await request(base, path + "/execute", { confirmation: true })).status).toBe(409);
  const unsupported = await (await request(base, "/api/agent/chat", input("删除 prd 集群", "unsupported"))).json();
  expect(unsupported.change).toBeUndefined(); expect(unsupported.answer).toContain("不会执行");
}));
it("uses a configured model planner for semantic tool selection and blocks unknown tools", async () => {
  const user: UserIdentity = { userId: "model-user", username: "model-user", roles: [], groups: [], modulePermissions: ["EKS", "Resource", "FinOps"] };
  const complete = vi.fn(async () => "根据健康事件证据生成的模型回答");
  const chat = new PlatformChat(new ModuleStore(), () => ({ planTools: async () => [{ phase: "query", tools: ["query_aws_health"], reason: "semantic" }], complete }));
  const result = await chat.chat(input("prd 最近有什么影响业务的云端维护通知"), user) as {tool_calls: {name:string}[]};
  expect(result.tool_calls.map(call => call.name)).toEqual(["query_aws_health"]); expect(complete).toHaveBeenCalledOnce();
  const invalid = new PlatformChat(new ModuleStore(), () => ({ planTools: async () => [{ phase: "query", tools: ["delete_cluster"], reason: "bad" }], complete }));
  await expect(invalid.chat(input("prd 看一下"), user)).rejects.toThrow("未授权工具");
});
