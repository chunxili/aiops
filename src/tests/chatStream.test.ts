import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createApp } from "../app/createApp.js";
import { PlatformChat, type ChatEvent } from "../modules/chat.js";
import { ModuleStore } from "../modules/store.js";
import { OpenAICompatibleChatAdapter } from "../agent/modelAdapter.js";
import { ToolRegistry } from "../tools/registry.js";
import { getAwsProvider } from "../integrations/aws/provider.js";
import type { UserIdentity } from "../auth/identity.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const user: UserIdentity = { userId: "stream-user", username: "Stream", roles: [], groups: [], modulePermissions: ["Resource", "EKS", "FinOps", "Delivery"] };
const input = (message: string) => ({ channel: "platform" as const, message, conversation_id: crypto.randomUUID(), request_id: crypto.randomUUID() });
type BrowserSSE = { read(body: ReadableStream<Uint8Array>, onEvent: (event: ChatEvent) => void): Promise<void> };
function browserParser(): BrowserSSE {
  const sandbox: { TextDecoder: typeof TextDecoder; AgentSSE?: BrowserSSE } = { TextDecoder };
  runInNewContext(readFileSync("agent-stream.js", "utf8"), sandbox); return sandbox.AgentSSE!;
}
function bytes(text: string, step = 3) {
  const buffer = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({ start(controller) { for (let i = 0; i < buffer.length; i += step) controller.enqueue(buffer.slice(i, i + step)); controller.close(); } });
}
async function fixture(test: (base: string) => Promise<void>) {
  vi.stubEnv("MODEL_PROVIDER", "mock");
  const server = createApp().listen(0), address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  try { await test("http://127.0.0.1:" + address.port); } finally { server.closeAllConnections(); server.close(); }
}
async function open(base: string, body: unknown, permissions?: string) {
  return fetch(base + "/api/agent/chat", { method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream", "x-user-id": user.userId, ...(permissions ? { "x-module-permissions": permissions } : {}) }, body: JSON.stringify(body) });
}
it("streams account recognition, per-account tools, correlation and deltas before final success", () => fixture(async base => {
  const response = await open(base, input("两个账号全面检查集群、AWS Health、费用、证书和 WAF"));
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const events: ChatEvent[] = []; let incremental = false;
  await browserParser().read(response.body!, event => { events.push(event); if (event.type === "delta") incremental = !events.some(row => row.type === "done"); });
  expect(events[0].type).toBe("account"); expect(events[0].accounts).toEqual(["wallpaper-prd", "wallpaper-stg"]);
  expect(events.map(event => event.seq)).toEqual(events.map((_event, index) => index + 1));
  expect(events.filter(row => row.type === "tool_start")).toHaveLength(10);
  expect(events.filter(row => row.type === "tool_result")).toHaveLength(10);
  expect(events.findIndex(row => row.type === "correlation")).toBeGreaterThan(events.reduce((last, row, index) => row.type === "tool_result" ? index : last, -1));
  expect(incremental).toBe(true); expect(events.filter(row => row.type === "delta").length).toBeGreaterThan(2);
  const final = events.at(-1)!.result as { answer: string; trace: ChatEvent[] };
  expect(events.at(-1)!.type).toBe("done"); expect(final.answer).toContain("4213.90");
  expect(events.filter(row => row.type === "delta").map(row => row.text).join("")).toBe(final.answer);
  expect(final.trace.some(row => row.type === "correlation")).toBe(true);
}));
it("clarifies missing accounts without querying tools", () => fixture(async base => {
  const events: ChatEvent[] = [];
  await browserParser().read((await open(base, input("查询集群"))).body!, event => { events.push(event); });
  expect(events.some(row => row.type === "tool_start")).toBe(false);
  expect((events.at(-1)!.result as {needs_clarification: boolean}).needs_clarification).toBe(true);
}));
it("reports permission errors as terminal errors, never done", () => fixture(async base => {
  const response = await open(base, input("prd 费用"), "EKS");
  const events: ChatEvent[] = [];
  await expect(browserParser().read(response.body!, event => { events.push(event); })).rejects.toThrow("权限");
  expect(events.some(row => row.type === "done")).toBe(false);
}));
it("validates malformed bodies before opening SSE", () => fixture(async base => {
  const response = await open(base, { channel: "platform", message: "" });
  expect(response.status).toBe(422); expect(response.headers.get("content-type")).toContain("application/json");
}));
it("replays requests without duplicate tools or plans", () => fixture(async base => {
  const body = input("stg WAF 封禁 198.51.100.79"), first: ChatEvent[] = [], second: ChatEvent[] = [];
  await browserParser().read((await open(base, body)).body!, event => { first.push(event); });
  await browserParser().read((await open(base, body)).body!, event => { second.push(event); });
  expect(second[0].type).toBe("replay"); expect(second.some(row => row.type === "tool_start")).toBe(false);
  expect((second.at(-1)!.result as {change: {id:string;status:string}}).change).toEqual((first.at(-1)!.result as {change: unknown}).change);
  expect((first.at(-1)!.result as {change: {status:string}}).change.status).toBe("pending_approval");
}));
it("cancels work before drafting a change and releases the conversation lock", async () => {
  vi.stubEnv("MODEL_PROVIDER", "mock");
  const store = new ModuleStore(), chat = new PlatformChat(store), controller = new AbortController(), body = input("stg WAF 封禁 192.0.2.79");
  await expect(chat.chat(body, user, { signal: controller.signal, onEvent: event => { if (event.type === "delta") controller.abort(new Error("stopped")); } })).rejects.toThrow("stopped");
  expect(store.query(user.userId, "waf", {}).changes.some(row => row.cidr === "192.0.2.79/32")).toBe(false);
  await expect(chat.chat({ ...body, request_id: crypto.randomUUID(), message: "stg WAF 黑名单" }, user)).resolves.toHaveProperty("answer");
});
it("decodes fragmented UTF-8, CRLF, heartbeat and multiline SSE data", async () => {
  const events: ChatEvent[] = [];
  const text = ': heartbeat\r\n\r\ndata: {"type":"delta",\r\ndata: "text":"中文费用🌤️"}\r\n\r\ndata: {"type":"done"}\r\n\r\n';
  await browserParser().read(bytes(text, 1), event => { events.push(event); });
  expect(events[0].text).toBe("中文费用🌤️"); expect(events).toHaveLength(2);
});
it("does not mark truncated or malformed streams successful", async () => {
  await expect(browserParser().read(bytes('data: {"type":"delta","text":"部分结论"}\n\n'), () => {})).rejects.toThrow("连接中断");
  await expect(browserParser().read(bytes('data: broken\n\n'), () => {})).rejects.toThrow();
});
it("forwards native OpenAI-compatible model deltas and sends stream=true", async () => {
  const mockFetch = vi.fn(async () => new Response(bytes('data: {"choices":[{"delta":{"content":"按账号"}}]}\n\ndata: {"choices":[{"delta":{"content":"分析"}}]}\n\ndata: [DONE]\n\n', 2), { headers: { "Content-Type": "text/event-stream" } }));
  vi.stubGlobal("fetch", mockFetch);
  const adapter = new OpenAICompatibleChatAdapter("http://local-model.invalid", "demo"), tokens: string[] = [];
  for await (const text of adapter.streamComplete({ message: "分析费用" }, new ToolRegistry(getAwsProvider()), [])) tokens.push(text);
  expect(tokens).toEqual(["按账号", "分析"]);
  const init = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(JSON.parse(String(init[1].body)).stream).toBe(true);
});
it("rejects a truncated model stream rather than returning a false final answer", async () => {
  vi.stubGlobal("fetch", async () => new Response(bytes('data: {"choices":[{"delta":{"content":"未完成"}}]}\n\n'), { headers: { "Content-Type": "text/event-stream" } }));
  const adapter = new OpenAICompatibleChatAdapter("http://local-model.invalid", "demo");
  const consume = async () => { for await (const _text of adapter.streamComplete({ message: "分析" }, new ToolRegistry(getAwsProvider()), [])) { /* consume */ } };
  await expect(consume()).rejects.toThrow("未完整结束");
});
it("routes graph summary through native streaming when a model supports it", async () => {
  const complete = vi.fn(async () => "must not be buffered");
  const chat = new PlatformChat(new ModuleStore(), () => ({ complete,
    planTools: async () => [{ phase: "query", tools: ["query_service_cost"], reason: "model" }],
    async *streamComplete() { yield "基于费用证据"; yield "的跨账号总结"; },
  }));
  const events: ChatEvent[] = [];
  const result = await chat.chat(input("两个账号费用"), user, { onEvent: event => { events.push(event); } }) as {answer: string};
  expect(result.answer).toBe("基于费用证据的跨账号总结");
  expect(events.find(event => event.type === "answer_start")?.mode).toBe("model-stream");
  expect(complete).not.toHaveBeenCalled(); expect(events.at(-1)!.type).toBe("done");
});
