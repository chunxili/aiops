import express from "express";
import { resolve } from "node:path";
import { z } from "zod";
import { extractIdentity, type UserIdentity } from "../auth/identity.js";
import { OperationsService } from "./service.js";
import { alertDetail, alertScenarios } from "./alertContext.js";

export function registerAlertCenter(app: express.Express, service: OperationsService) {
  app.get("/alert-center", (_req, res) => res.sendFile(resolve("public/alerts/index.html")));
  app.use("/alert-center/assets", express.static(resolve("public/alerts"), { index: false, dotfiles: "deny" }));
  const router = express.Router();
  router.use((req, res, next) => {
    const trusted = process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true";
    if (trusted && !req.header("x-user-id")?.trim()) { res.sendStatus(401); return; }
    const user = extractIdentity(req, trusted);
    if (!["Alert", "AIOps", "EKS", "Log"].every(permission => user.modulePermissions.includes(permission))) { res.sendStatus(403); return; }
    if (req.method !== "GET" && req.header("sec-fetch-site") && !["same-origin", "none"].includes(req.header("sec-fetch-site")!)) { res.sendStatus(403); return; }
    res.locals.user = user; res.set("Cache-Control", "no-store"); next();
  });
  const initializing = new Map<string, Promise<void>>();
  async function seed(user: UserIdentity) {
    if (initializing.has(user.userId)) return initializing.get(user.userId);
    const pending = (async () => {
      for (const [scenario, config] of Object.entries(alertScenarios)) {
        if (service.list(user.userId).some(run => run.source === "alert" && run.scenario === scenario)) continue;
        await service.execute(user, scenario as keyof typeof alertScenarios, "alert", config.account, config.title);
      }
    })();
    initializing.set(user.userId, pending);
    try { await pending; } finally { initializing.delete(user.userId); }
  }
  router.get("/", (_req, res) => res.json({ mode: "mock", alerts: service.list(res.locals.user.userId).filter(run => run.source === "alert").map(alertDetail) }));
  router.post("/demo", async (_req, res, next) => {
    try { await seed(res.locals.user); res.status(201).json({ mode: "mock" }); } catch (error) { next(error); }
  });
  router.get("/:id", (req, res) => {
    const run = service.get(res.locals.user.userId, req.params.id);
    if (!run || run.source !== "alert") { res.sendStatus(404); return; }
    res.json(alertDetail(run));
  });
  router.post("/:id/chat", async (req, res, next) => {
    try {
      const { message } = z.object({ message: z.string().trim().min(1).max(2000) }).parse(req.body);
      const response = await service.followUp(res.locals.user, req.params.id, message);
      if (!response) { res.sendStatus(404); return; }
      res.json(response);
    } catch (error) { next(error); }
  });
  app.use("/api/alert-center", router);
}
