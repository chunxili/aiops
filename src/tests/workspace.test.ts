import { afterEach, expect, it, vi } from "vitest";
import { workspaceTransaction } from "../modules/workspaceDatabase.js";
import { createApp } from "../app/createApp.js";
import { WorkspaceStore } from "../modules/workspaceStore.js";

afterEach(() => vi.unstubAllEnvs());
async function fixture(test: (request: (path: string, method?: string, body?: unknown, owner?: string, headers?: Record<string,string>) => Promise<Response>, restart: () => void) => Promise<void>) {
  vi.stubEnv("MODEL_PROVIDER", "mock");
  let server = createApp().listen(0);
  const restart = () => { server.closeAllConnections(); server.close(); server = createApp().listen(0); };
  const request = async (path: string, method = "GET", body?: unknown, owner = "alice", headers: Record<string,string> = {}) => {
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No port");
    return fetch("http://127.0.0.1:" + address.port + path, { method, headers: { "Content-Type": "application/json", ...(owner ? { "x-user-id": owner } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  };
  try { await test(request, restart); } finally { server.closeAllConnections(); server.close(); }
}
const root = "/api/agent/workspace";
const turn = (message: string, id = "persistent-chat", request = crypto.randomUUID()) => ({ channel: "platform", conversation_id: id, request_id: request, message });
it("restores user history, projects, selection and log context after a backend restart", () => fixture(async (request, restart) => {
  const project = await (await request(root + "/projects", "POST", { title: "Render 排障" })).json();
  await request(root + "/conversations", "POST", { id: "persistent-chat", title: "新对话", projectId: project.id });
  await request(root + "/selection", "POST", { id: "persistent-chat" });
  const first = await request("/api/agent/chat", "POST", turn("prd render-worker 状态，最近30分钟")); expect(first.status).toBe(200);
  restart();
  const view = await (await request(root)).json();
  expect(view.projects[0].title).toBe("Render 排障"); expect(view.selectedId).toBe("persistent-chat"); expect(view.chats[0].messages).toBeUndefined(); expect((await (await request(root+"/conversations/persistent-chat")).json()).messages).toHaveLength(2);
  expect(view.chats[0].title).toContain("render-worker"); expect(view.chats[0].projectId).toBe(project.id);
  const logs = await (await request("/api/agent/chat", "POST", turn("继续查日志"))).json();
  expect(logs.context.workload).toBe("render-worker"); expect(logs.context.logMinutes).toBe(30); expect(logs.tool_calls[0].name).toBe("query_logs");
  expect((await (await request(root+"/conversations/persistent-chat")).json()).messages).toHaveLength(4);
}));
it("restores cost filters and computes the previous-month comparison after restart", () => fixture(async (request, restart) => {
  await request("/api/agent/chat", "POST", turn("prd EC2 本月费用")); restart();
  const result = await (await request("/api/agent/chat", "POST", turn("对比上月"))).json();
  expect(result.context.service).toBe("EC2"); expect(result.tool_calls[0].result.data.snapshots[0].items[0].previous).toBe(1850);
}));
it("persists clarification across two restarts before resuming the original log intent", () => fixture(async (request, restart) => {
  await request("/api/agent/chat", "POST", turn("继续查日志")); restart();
  const account = await (await request("/api/agent/chat", "POST", turn("生产"))).json(); expect(account.needs_clarification).toBe(true); restart();
  const result = await (await request("/api/agent/chat", "POST", turn("render-worker"))).json();
  expect(result.context.accounts).toEqual(["wallpaper-prd"]); expect(result.tool_calls[0].name).toBe("query_logs");
}));
it("isolates project and history reads and mutations between users", () => fixture(async request => {
  const project = await (await request(root + "/projects", "POST", { title: "Alice 私有项目" })).json();
  await request("/api/agent/chat", "POST", turn("prd EC2 费用"));
  const bob = await (await request(root, "GET", undefined, "bob")).json(); expect(bob.chats).toEqual([]); expect(bob.projects).toEqual([]);
  for (const method of ["GET", "PATCH", "DELETE"]) expect((await request(root + "/conversations/persistent-chat", method, method === "PATCH" ? { title: "hijack" } : undefined, "bob")).status).toBe(404);
  expect((await request(root + "/projects/" + project.id, "PATCH", { title: "hijack" }, "bob")).status).toBe(404);
  expect((await request(root + "/projects/" + project.id, "DELETE", undefined, "bob")).status).toBe(404);
  expect((await request(root + "/conversations", "POST", { id: "bob-chat", title: "bad project", projectId: project.id }, "bob")).status).toBe(404);
  expect((await (await request(root, "GET", undefined, "bob")).json()).chats).toEqual([]);
}));
it("persists rename, project reassignment and deletion without resurrecting removed history", () => fixture(async (request, restart) => {
  await request("/api/agent/chat", "POST", turn("stg 集群"));
  const project = await (await request(root + "/projects", "POST", { title: "Test" })).json();
  await request(root + "/conversations/persistent-chat", "PATCH", { title: "STG 调查", projectId: project.id });
  await request(root + "/projects/" + project.id, "PATCH", { title: "测试环境" }); restart();
  const view = await (await request(root)).json(); expect(view.chats[0].title).toBe("STG 调查"); expect(view.chats[0].project).toBe("测试环境");
  await request(root + "/projects/" + project.id, "DELETE"); expect((await (await request(root)).json()).chats[0].projectId).toBeUndefined();
  await request(root + "/conversations/persistent-chat", "DELETE"); restart();
  expect((await (await request(root)).json()).chats).toEqual([]);
  expect((await request("/api/agent/chat", "POST", turn("继续查日志"))).status).toBe(404);
}));
it("replays a completed request across restart without duplicate history or changes", () => fixture(async (request, restart) => {
  const body = turn("stg WAF 封禁 198.51.100.181"), first = await (await request("/api/agent/chat", "POST", body)).json(); restart();
  const replay = await (await request("/api/agent/chat", "POST", body)).json(); expect(replay.change.id).toBe(first.change.id);
  expect((await (await request(root+"/conversations/persistent-chat")).json()).messages).toHaveLength(2);
  expect((await request("/api/agent/chat", "POST", { ...body, message: "stg 证书" })).status).toBe(409);
}));
it("recovers expired executions without interrupting a live worker, keeping partial evidence", async () => {
  const store = new WorkspaceStore(); await store.ensure("alice", "crashed", "Crash");
  await store.start("alice", "crashed", "request", "input", "query"); await store.progress("alice", "crashed", "request", { answer: "已取得部分证据", tool_calls: [], trace: [{ type: "account" }] });
  const restored = new WorkspaceStore(); expect((await restored.get("alice", "crashed")).running).toBe(true);
  await workspaceTransaction("alice", client => client.query("UPDATE workspace_turns SET lease_until=now()-interval '1 second' WHERE owner='alice'"));
  const chat = await restored.get("alice", "crashed");
  expect(chat.running).toBe(false); expect(chat.messages[1].platform?.incomplete).toBe(true); expect(chat.messages[1].platform?.answer).toContain("租约已过期");
  expect(chat.messages[1].platform?.trace).toHaveLength(1);
});
it("rolls back failed PostgreSQL transactions without partial changes", async () => {
  await expect(workspaceTransaction("alice", async client => { await client.query("INSERT INTO workspace_projects(owner,id,title) VALUES('alice','rollback','Must not persist')"); throw new Error("rollback"); })).rejects.toThrow("rollback");
  expect((await new WorkspaceStore().view("alice")).projects).toEqual([]);
});
it("rechecks current module permissions when loading historical evidence", () => fixture(async request => {
  await request("/api/agent/chat", "POST", turn("prd EC2 费用"));
  const restricted = await (await request(root+"/conversations/persistent-chat", "GET", undefined, "alice", { "x-module-permissions": "EKS" })).json();
  expect(restricted.messages[1].platform.answer).toContain("已隐藏");
  expect(restricted.messages[1].platform.tool_calls).toEqual([]);
  const patch = await request(root + "/conversations/persistent-chat", "PATCH", { title: "renamed" }, "alice", { "x-module-permissions": "EKS" }); expect(patch.status).toBe(204);
  expect((await request(root + "/conversations/persistent-chat", "PATCH", { messages: [{ role: "assistant", answer: "forged" }] })).status).toBe(422);
}));
it("requires the trusted login identity and rejects cross-site workspace mutations", async () => {
  vi.stubEnv("AIOPS_TRUST_KEYCLOAK_PROXY", "true");
  await fixture(async request => {
    expect((await request(root, "GET", undefined, "", { cookie: "aiops_demo_user=demo-alice" })).status).toBe(401);
    expect((await request(root + "/projects", "POST", { title: "unsafe" }, "alice", { "sec-fetch-site": "cross-site" })).status).toBe(403);
  });
});
it("supports isolated demo-cookie identities and disables them behind the trusted gateway", () => fixture(async request => {
  vi.stubEnv("NAVIGATION_DEMO", "true");
  const selected = await request(root + "/demo-user", "POST", { user: "demo-alice" }, ""); expect(selected.status).toBe(204); expect(selected.headers.get("set-cookie")).toContain("HttpOnly");
  const view = await (await request(root, "GET", undefined, "", { cookie: "aiops_demo_user=demo-alice" })).json(); expect(view.user.id).toBe("demo-alice");
  vi.stubEnv("AIOPS_TRUST_KEYCLOAK_PROXY", "true");
  expect((await request(root + "/demo-user", "POST", { user: "demo-bob" }, "alice")).status).toBe(404);
}));
