import { dshModelConfig } from "./config.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import type { ToolRegistry } from "../../tools/registry.js";
import type { ToolCall } from "../../schemas/agent.js";

export type PilotEvent = { type: "status" | "delta"; text: string; agentId?: string };
export type DshResult = { answer: string; rootSessionId: string; events: PilotEvent[]; calls: ToolCall[] };
export async function runDshPilot(registry: ToolRegistry, question: string, onEvent?: (event: PilotEvent) => void | Promise<void>, signal?: AbortSignal): Promise<DshResult> {
  signal?.throwIfAborted();
  const modelConfig = dshModelConfig();
  const directory = resolve("deploy/dsh-pilot");
  const executable = process.env.DSH_NODE_BIN ?? join(directory, "node_modules/node/bin", process.platform === "win32" ? "node.exe" : "node");
  const cli = join(directory, "node_modules/@deepseek-ai/dsh/lib/bin.js");
  if (!existsSync(executable) || !existsSync(cli)) throw new Error("DSH 尚未安装，请运行 npm run dsh:install；不会降级为旧 Agent");
  if (process.env.NODE_ENV === "production" || process.env.AIOPS_AWS_MODE === "assume-role") throw new Error("DSH 试点仅允许非生产假数据环境");
  const version = JSON.parse(await readFile(join(directory, "node_modules/@deepseek-ai/dsh/package.json"), "utf8")).version;
  if (version !== "0.2.2-rc.5") throw new Error("DSH 试点需要锁定的 0.2.2-rc.5 版本");
  const timeout = Math.min(120_000, Math.max(1000, Number(process.env.DSH_PILOT_TIMEOUT_MS ?? 45_000)));
  const combined = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]);
  const rootSessionId = randomUUID();
  const events: PilotEvent[] = [], calls: ToolCall[] = [];
  const token = randomBytes(32).toString("hex");
  let toolBudget = 6, child: ChildProcessWithoutNullStreams | undefined;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let id = 0, answer = "", stderr = "", failed: Error | undefined;
  const emit = async (event: PilotEvent) => { events.push(event); await onEvent?.(event); };
  const abort = () => { failed = new Error("DSH 调查取消或超时"); for (const p of pending.values()) p.reject(failed); pending.clear(); child?.kill(); };
  async function body(req: IncomingMessage) {
    let text = "";
    for await (const chunk of req) { text += chunk; if (text.length > 100_000) throw Error("Bridge body too large"); }
    return JSON.parse(text || "{}");
  }
  const server = createServer(async (req, res) => {
    try {
      const auth = Buffer.from(req.headers.authorization ?? ""); const expected = Buffer.from("Bearer " + token);
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) { res.writeHead(401).end(); return; }
      if (req.method !== "POST") { res.writeHead(405).end(); return; }
      combined.throwIfAborted();
      const input = await body(req);
      let value: unknown;
      if (req.url === "/catalog") value = { tools: registry.manifests(), question, rootSessionId, canDelegate: registry.names().includes("query_cluster_status") };
      else if (req.url === "/tool") {
        if (typeof input.name !== "string" || Object.keys(input).some(k => k !== "name")) throw Error("只允许当前绑定范围内的工具名");
        if (--toolBudget < 0) throw Error("工具预算已耗尽");
        const result = await registry.run(input.name);
        combined.throwIfAborted();
        calls.push({ name: input.name, result, phase: "dsh-cluster-agent", reason: "专业 Agent 加载 Skill 后调用原 ToolRegistry" });
        value = result;
      } else if (req.url === "/failure") {
        failed = new Error("DSH 工具执行失败：" + String(input.tool).slice(0,80)); value = { ok: true };
      } else if (req.url === "/event") {
        if (!["status", "delta"].includes(input.type) || typeof input.text !== "string" || input.text.length > 10_000) throw Error("Invalid event");
        await emit({ type: input.type, text: input.text, agentId: typeof input.agentId === "string" ? input.agentId : undefined }); value = { ok: true };
      } else { res.writeHead(404).end(); return; }
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(value));
    } catch (error) {
      res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ detail: error instanceof Error ? error.message : "Bridge rejected" }));
    }
  });
  await mkdir(resolve(".dsh-pilot/runs"), { recursive: true });
  const home = await mkdtemp(resolve(".dsh-pilot/runs/run-"));
  const workspace = join(home, "workspace"); await mkdir(workspace);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const address = server.address(); if (!address || typeof address === "string") throw Error("Bridge not bound");
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "SYSTEMROOT", "WINDIR", "PATH", "Path", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME"]) if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, { DSH_HOME: home, AIOPS_DSH_BRIDGE_URL: `http://127.0.0.1:${address.port}`, AIOPS_DSH_BRIDGE_TOKEN: token, NODE_ENV: "test", DSH_MODEL_BASE_URL: modelConfig.baseUrl, DSH_MODEL_NAME: modelConfig.model, DSH_MODEL_API_KEY: modelConfig.apiKey, DSH_MODEL_TIMEOUT_MS: String(modelConfig.timeoutMs) });
  async function request(method: string, params: unknown = {}) {
    combined.throwIfAborted();
    if (!child || child.exitCode !== null || failed) throw failed ?? Error("DSH process unavailable");
    const requestId = ++id;
    const reply = new Promise<any>((resolve, reject) => pending.set(requestId, { resolve, reject }));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    return reply;
  }
  try {
    const patch = join(home, "aiops.patch.json");
    await new Promise<void>((done, reject) => {
      const preparer = spawn(executable, [join(directory, "prepare.mjs"), patch], { cwd: directory, windowsHide: true, env, signal: combined });
      let err = ""; preparer.stderr.on("data", d => err += d); preparer.on("error", reject); preparer.on("exit", code => code === 0 ? done() : reject(Error("DSH profile 配置失败: " + err.slice(-1500))));
    });
    child = spawn(executable, [cli, "--profile", "sdk-minimal", "--patch", patch], { cwd: directory, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.on("data", data => stderr = (stderr + data).slice(-5000));
    child.on("error", error => { failed = error; for (const p of pending.values()) p.reject(error); pending.clear(); });
    child.on("exit", code => { if (pending.size) { failed = new Error(`DSH process exited (${code}): ${stderr.slice(-2000)}`); for (const p of pending.values()) p.reject(failed); pending.clear(); } });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      try {
        const frame = JSON.parse(line);
        if (typeof frame.id === "number") { const p = pending.get(frame.id); pending.delete(frame.id); frame.error ? p?.reject(Error("DSH SDK: " + frame.error.message)) : p?.resolve(frame.result); }
        if (frame.method === "session.event" && frame.params?.sessionId === rootSessionId) {
          const event = frame.params.event;
          if (event?.type === "assistant/message") {
            const content = event.message?.content ?? event.data?.message?.content ?? event.content;
            if (Array.isArray(content)) answer = content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
          }
          if (event?.type === "turn/end" && ["error", "max-tokens", "aborted"].includes(event.reason)) failed = Error("DSH 未完成调查: " + event.reason);
        }
      } catch { failed = Error("DSH SDK 返回了无效协议数据"); for (const p of pending.values()) p.reject(failed); pending.clear(); }
    });
    combined.addEventListener("abort", abort, { once: true });
    await request("initialize", { cwd: workspace, provider: "aiops-internal", model: modelConfig.model, maxTokens: 4096 });
    await emit({ type: "status", text: "真实 DSH 已连接内部 OpenAI 兼容模型；AWS 使用假数据" });
    await request("session/prompt", { sessionId: rootSessionId, contentBlocks: [{ type: "text", text: question }] });
    await request("session/wait", { sessionId: rootSessionId });
    if (failed) throw failed;
    if (!answer) throw Error("DSH 没有返回主 Agent 最终回答");
    await request("shutdown");
    return { answer, rootSessionId, calls, events };
  } finally {
    combined.removeEventListener("abort", abort);
    if (child && child.exitCode === null) { child.stdin.end(); await new Promise<void>(r => { const timer = setTimeout(() => { child?.kill(); r(); }, 1000); child!.once("exit", () => { clearTimeout(timer); r(); }); }); }
    for (const p of pending.values()) p.reject(Error("DSH runtime closed")); pending.clear();
    server.closeAllConnections(); await new Promise<void>(r => server.close(() => r()));
  }
}
