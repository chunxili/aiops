import express from "express";
import { resolve } from "node:path";
import { z } from "zod";
import { extractIdentity } from "../auth/identity.js";
import { OperationsService, canReadRun } from "./service.js";
import { moduleContent, moduleShell } from "../navigation/shell.js";
import { knowledgePack } from "../agent/knowledge.js";
import { evaluateSuite } from "../agent/evaluation.js";
import { modelCapacity } from "../agent/modelGovernance.js";
import { WorkspaceStore } from "../modules/workspaceStore.js";

export function registerOperations(app: express.Express, service = new OperationsService()) {
  const workspace = new WorkspaceStore();
  app.get("/operations", (req, res) => res.redirect("/agent-chat/demo/?view=governance" + (typeof req.query.run === "string" ? "&run=" + encodeURIComponent(req.query.run) : "")));
  app.get("/operations/content", (_req, res) => res.send(moduleContent("public/operations/index.html")));
  app.use("/operations/assets", express.static(resolve("public/operations"), { index: false, dotfiles: "deny" }));
  const router = express.Router();
  router.use((req, res, next) => {
    const trusted = process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true";
    if (trusted && !req.header("x-user-id")?.trim()) { res.sendStatus(401); return; }
    const user = extractIdentity(req, trusted);
    if (!user.modulePermissions.includes("AIOps")) { res.sendStatus(403); return; }
    if (req.method !== "GET" && req.header("sec-fetch-site") && !["same-origin", "none"].includes(req.header("sec-fetch-site")!)) { res.sendStatus(403); return; }
    res.locals.user = user; res.set("Cache-Control", "no-store"); next();
  });
  router.get("/runs", (_req, res) => res.json(service.list(res.locals.user.userId).filter(run => canReadRun(res.locals.user,run))));
  router.get("/metrics", async (_req, res, next) => { try { res.json({ ...service.metrics(res.locals.user.userId,res.locals.user.modulePermissions), chat: await workspace.governance(res.locals.user.userId), chatModelMetrics: await workspace.modelMetrics(res.locals.user.userId) }); } catch(error) { next(error); } });
  router.get("/evaluations", async (_req,res,next) => { try { res.json(await workspace.evaluation(res.locals.user.userId)); } catch(error) { next(error); } });
  router.get("/knowledge", (_req, res) => { const pack = knowledgePack(); res.json({ ...pack, domains: pack.domains.filter(d => res.locals.user.modulePermissions.includes(d.permission)) }); });
  router.get("/capacity", (_req, res) => res.json(modelCapacity()));
  const evaluating = new Set<string>();
  router.post("/evaluations", async (_req, res, next) => {
    const user = res.locals.user;
    if (evaluating.has(user.userId)) { res.status(409).json({ detail: "当前用户的评测仍在运行" }); return; }
    evaluating.add(user.userId);
    try { const result = await evaluateSuite(user); await workspace.saveEvaluation(user.userId,result); res.json(result); } catch(error) { next(error); } finally { evaluating.delete(user.userId); }
  });
  router.get("/runs/:id", (req, res) => {
    const run = service.get(res.locals.user.userId, req.params.id);
    if (!run || !canReadRun(res.locals.user,run)) { res.sendStatus(404); return; }
    res.json(run);
  });
  router.post("/runs", async (req, res, next) => {
    try {
      const input = z.object({
        scenario: z.enum(["capacity", "healthy", "missing", "tool_failure", "oom", "crashloop", "release_change", "database", "change_review", "noise"]),
        source: z.enum(["chat", "alert"]), account: z.enum(["wallpaper-stg", "wallpaper-prd"]),
        message: z.string().min(1).max(2000),
      }).parse(req.body);
      const required = input.scenario === "database" ? ["Resource"] : input.scenario === "change_review" ? [] : input.scenario === "noise" ? ["Alert"] : ["Alert","EKS","Log"];
      if (!required.every(p => res.locals.user.modulePermissions.includes(p))) { res.sendStatus(403); return; }
      res.status(201).json(await service.execute(res.locals.user, input.scenario, input.source, input.account, input.message));
    } catch (error) { next(error); }
  });
  router.put("/runs/:id/feedback", (req, res) => {
    const existing = service.get(res.locals.user.userId,req.params.id);
    if (!existing || !canReadRun(res.locals.user,existing)) { res.sendStatus(404); return; }
    const input = z.object({ value: z.enum(["helpful", "unhelpful"]), reason: z.enum(["inaccurate", "incomplete", "wrong_scope", "wrong_tools", "slow", "helpful"]).optional() }).strict().parse(req.body);
    const run = service.feedback(res.locals.user.userId, req.params.id, input.value, input.reason);
    if (!run) { res.sendStatus(404); return; }
    res.json(run);
  });
  app.use("/api/operations", router);
}
