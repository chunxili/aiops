import express from "express";
import { z } from "zod";
import { extractIdentity, type UserIdentity } from "../auth/identity.js";
import { ModuleError, type ModuleStore } from "./store.js";
import type { PlatformChat } from "./chat.js";
import { historyQuery, messageQuery } from "./workspacePagination.js";

export function registerWorkspace(app: express.Express, chat: PlatformChat, modules: ModuleStore) {
  const api = express.Router(), store = chat.workspace;
  const route = (action: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler => (req, res, next) => { action(req, res).catch(next); };
  const text = z.string().trim().min(1).max(100), identifier = z.string().min(1).max(100);
  api.use((req, res, next) => {
    if (req.method !== "GET" && req.header("sec-fetch-site") && !["same-origin", "none"].includes(req.header("sec-fetch-site")!)) { res.sendStatus(403); return; }
    res.locals.user = extractIdentity(req, process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true"); res.set("Cache-Control", "no-store"); next();
  });
  function visible(value: Awaited<ReturnType<typeof store.get>>, user: UserIdentity) {
    for (const message of value.messages) if ("platform" in message && message.platform) {
      const data = message.platform;
      if (data.tool_calls?.some((call: {name: string;result:{category:string}}) => !user.modulePermissions.includes(call.result.category) || (call.name === "query_logs" && !user.modulePermissions.includes("EKS")))) message.platform = { answer: "当前模块权限不足，历史分析证据已隐藏。", tool_calls: [] };
      else if (data.change) {
        if (!user.modulePermissions.includes("Delivery")) delete data.change;
        else { const change = modules.query(user.userId, data.change.module, {}).changes.find(item => item.id === data.change.id); if (change) data.change = change; }
      }
    }
    return value;
  }
  api.get("/", route(async (req, res) => { const user: UserIdentity = res.locals.user; res.json({ ...await store.view(user.userId,historyQuery.parse(req.query)), storage: "postgresql", user: { id: user.userId, name: user.username }, demo: process.env.NAVIGATION_DEMO === "true" && process.env.NODE_ENV !== "production" && process.env.AIOPS_TRUST_KEYCLOAK_PROXY !== "true" }); }));
  api.post("/projects", route(async (req, res) => { const body = z.object({ title: text }).strict().parse(req.body); res.status(201).json(await store.project(res.locals.user.userId, body.title)); }));
  api.patch("/projects/:id", route(async (req, res) => { await store.changeProject(res.locals.user.userId, req.params.id, z.object({ title: text }).strict().parse(req.body).title); res.sendStatus(204); }));
  api.delete("/projects/:id", route(async (req, res) => { await store.changeProject(res.locals.user.userId, req.params.id); res.sendStatus(204); }));
  api.post("/conversations", route(async (req, res) => {
    const input = z.object({ id: identifier, title: text, projectId: identifier.optional(), alertId: identifier.optional() }).strict().parse(req.body), owner = res.locals.user.userId;
    await store.create(owner, input); res.status(201).json({ id: input.id });
  }));
  api.get("/conversations/:id", route(async (req, res) => { const user: UserIdentity = res.locals.user; res.json(visible(await store.get(user.userId,req.params.id,messageQuery.parse(req.query)),user)); }));
  api.patch("/conversations/:id", route(async (req, res) => {
    const input = z.object({ title: text.optional(), projectId: identifier.nullable().optional() }).strict().parse(req.body);
    await store.patch(res.locals.user.userId, req.params.id, input); res.sendStatus(204);
  }));
  api.delete("/conversations/:id", route(async (req, res) => {
    const owner = res.locals.user.userId; if (chat.isActive(owner, req.params.id)) throw new ModuleError("会话仍在分析中，请先停止生成", 409);
    await store.remove(owner, req.params.id); res.sendStatus(204);
  }));
  api.post("/selection", route(async (req, res) => { const input = z.object({ id: identifier.optional() }).strict().parse(req.body); await store.select(res.locals.user.userId, input.id); res.sendStatus(204); }));
  api.post("/demo-user", route(async (req, res) => {
    if (process.env.NAVIGATION_DEMO !== "true" || process.env.NODE_ENV === "production" || process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true") { res.sendStatus(404); return; }
    const { user } = z.object({ user: z.enum(["local-user", "demo-alice", "demo-bob"]) }).strict().parse(req.body);
    res.cookie("aiops_demo_user", user, { httpOnly: true, sameSite: "strict", path: "/" }); res.sendStatus(204);
  }));
  api.post("/conversations/:id/feedback", route(async (req,res) => {
    const input = z.object({ requestId: identifier, value: z.enum(["helpful","unhelpful"]), reason: z.enum(["inaccurate","incomplete","wrong_scope","wrong_tools","slow","helpful"]).optional() }).strict().parse(req.body);
    await store.feedback(res.locals.user.userId,req.params.id,input.requestId,input.value,input.reason); res.sendStatus(204);
  }));
  app.use("/api/agent/workspace", api);
}
