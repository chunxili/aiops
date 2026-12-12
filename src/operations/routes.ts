import express from "express";
import { resolve } from "node:path";
import { z } from "zod";
import { extractIdentity } from "../auth/identity.js";
import { OperationsService } from "./service.js";
import { moduleContent, moduleShell } from "../navigation/shell.js";

export function registerOperations(app: express.Express, service = new OperationsService()) {
  app.get("/operations", (req, res) => res.send(moduleShell("Agent 运行中心 / 证据 RCA", "/operations", "/operations/content", req.originalUrl)));
  app.get("/operations/content", (_req, res) => res.send(moduleContent("public/operations/index.html")));
  app.use("/operations/assets", express.static(resolve("public/operations"), { index: false, dotfiles: "deny" }));
  const router = express.Router();
  router.use((req, res, next) => {
    const trusted = process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true";
    if (trusted && !req.header("x-user-id")?.trim()) { res.sendStatus(401); return; }
    const user = extractIdentity(req, trusted);
    if (!user.modulePermissions.includes("AIOps")) { res.sendStatus(403); return; }
    res.locals.user = user; res.set("Cache-Control", "no-store"); next();
  });
  router.get("/runs", (_req, res) => res.json(service.list(res.locals.user.userId)));
  router.get("/metrics", (_req, res) => res.json(service.metrics(res.locals.user.userId)));
  router.get("/runs/:id", (req, res) => {
    const run = service.get(res.locals.user.userId, req.params.id);
    if (!run) { res.sendStatus(404); return; }
    res.json(run);
  });
  router.post("/runs", async (req, res, next) => {
    try {
      const input = z.object({
        scenario: z.enum(["capacity", "healthy", "missing", "tool_failure", "oom", "crashloop", "release_change"]),
        source: z.enum(["chat", "alert"]), account: z.enum(["wallpaper-stg", "wallpaper-prd"]),
        message: z.string().min(1).max(2000),
      }).parse(req.body);
      res.status(201).json(await service.execute(res.locals.user, input.scenario, input.source, input.account, input.message));
    } catch (error) { next(error); }
  });
  router.put("/runs/:id/feedback", (req, res) => {
    const input = z.object({ value: z.enum(["helpful", "unhelpful"]) }).parse(req.body);
    const run = service.feedback(res.locals.user.userId, req.params.id, input.value);
    if (!run) { res.sendStatus(404); return; }
    res.json(run);
  });
  app.use("/api/operations", router);
}
