import express from "express";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { extractIdentity } from "../auth/identity.js";
import { moduleShell } from "../navigation/shell.js";
import { InvestigationConflict, type OperationsService } from "../operations/service.js";
import { accounts, modules, type ModuleName } from "./catalog.js";
import { ModuleError, ModuleStore } from "./store.js";

const moduleSchema = z.enum(["eks", "health", "cost-overview", "cost-explorer", "commitments", "unit-cost", "certificates", "waf"]);
const changeSchema = z.object({ type: z.enum(["renew_certificate", "validate_certificate", "deploy_certificate", "block_ip", "unblock_ip"]), target: z.string().min(1).max(80), cidr: z.string().trim().min(1).max(80).optional(), reason: z.string().trim().min(1).max(500), key: z.string().trim().min(1).max(100) }).strict();
export function registerModules(app: express.Express, operations: OperationsService, store = new ModuleStore()) {
  for (const [key, config] of Object.entries(modules)) app.get(config.path, (req, res) => res.send(moduleShell(config.title, config.path, "/modules/content/" + key, req.originalUrl)));
  app.use("/modules/assets", express.static(resolve("public/modules"), { index: false, dotfiles: "deny" }));
  app.get("/modules/content/:module", (req, res, next) => {
    try {
      const module = moduleSchema.parse(req.params.module);
      res.send(readFileSync(resolve("public/modules/index.html"), "utf8").replaceAll("__MODULE__", module));
    } catch (error) { next(error); }
  });
  const api = express.Router();
  api.use((req, res, next) => {
    const trusted = process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true";
    if (trusted && !req.header("x-user-id")?.trim()) { res.sendStatus(401); return; }
    if (req.method !== "GET" && req.header("sec-fetch-site") && !["same-origin", "none"].includes(req.header("sec-fetch-site")!)) { res.sendStatus(403); return; }
    res.locals.user = extractIdentity(req, trusted); res.set("Cache-Control", "no-store"); next();
  });
  function requireModule(res: express.Response, module: ModuleName, write = false) {
    const permissions: string[] = res.locals.user.modulePermissions;
    if (!permissions.includes(modules[module].permission) || (write && !permissions.includes("Delivery"))) throw new ModuleError("没有当前模块或变更审批权限", 403);
  }
  api.get("/:module", (req, res, next) => {
    try {
      const module = moduleSchema.parse(req.params.module); requireModule(res, module);
      const filter = z.object({ account: z.enum(accounts).optional(), search: z.string().max(100).optional(), period: z.enum(["current", "previous"]).optional(), service: z.enum(["EC2", "EKS", "CloudWatch"]).optional(), groupBy: z.enum(["account", "service"]).optional() }).strict().parse(req.query);
      res.json({ ...store.query(res.locals.user.userId, module, filter), title: modules[module].title, canWrite: res.locals.user.modulePermissions.includes("Delivery") });
    } catch (error) { next(error); }
  });
  api.post("/eks/:id/analyze", async (req, res, next) => {
    try {
      requireModule(res, "eks");
      if (!["AIOps", "Alert", "Log"].every(permission => res.locals.user.modulePermissions.includes(permission))) throw new ModuleError("RCA 还需要 AIOps、Alert 和 Log 权限", 403);
      const cluster = store.clusterItems().find(item => item.id === req.params.id);
      if (!cluster) throw new ModuleError("集群不存在", 404);
      const { key } = z.object({ key: z.string().trim().min(1).max(100).optional() }).strict().parse(req.body);
      const run = await operations.execute(res.locals.user, cluster.status === "Warning" ? "capacity" : "healthy", "alert", cluster.account, "分析集群状态与调度证据", { clusterName: cluster.name, executionKey: key });
      res.status(201).json({ mode: "mock", alertUrl: "/alert-center?alert=" + encodeURIComponent(run.id), run });
    } catch (error) { next(error); }
  });
  api.post("/health/:id/state", (req, res, next) => {
    try {
      requireModule(res, "health");
      const input = z.object({ state: z.enum(["acknowledged", "resolved"]), reason: z.string().trim().min(1).max(500) }).strict().parse(req.body);
      res.json({ mode: "mock", event: store.healthAction(res.locals.user.userId, req.params.id, input.state, input.reason) });
    } catch (error) { next(error); }
  });
  api.post("/changes", (req, res, next) => {
    try {
      const input = changeSchema.parse(req.body); requireModule(res, input.type.endsWith("certificate") ? "certificates" : "waf", true);
      res.status(201).json({ mode: "mock", change: store.createChange(res.locals.user.userId, input) });
    } catch (error) { next(error); }
  });
  api.post("/changes/:id/:action", (req, res, next) => {
    try {
      const action = z.enum(["approve", "reject", "execute"]).parse(req.params.action);
      z.object({ confirmation: z.literal(true) }).strict().parse(req.body);
      const owner = res.locals.user.userId;
      const plans = [store.query(owner, "certificates", {}).changes, store.query(owner, "waf", {}).changes].flat();
      const plan = plans.find(item => item.id === req.params.id); if (!plan) throw new ModuleError("变更不存在或不属于当前用户", 404);
      requireModule(res, plan.module, true);
      res.json({ mode: "mock", change: store.transition(owner, plan.id, action) });
    } catch (error) { next(error); }
  });
  api.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (error instanceof InvestigationConflict) { res.status(409).json({ detail: error.message }); return; }
    if (error instanceof ModuleError) { res.status(error.status).json({ detail: error.message }); return; } next(error);
  });
  app.use("/api/modules", api);
}
