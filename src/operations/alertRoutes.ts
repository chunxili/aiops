import express from "express";
import { resolve } from "node:path";
import { z } from "zod";
import { extractIdentity, type UserIdentity } from "../auth/identity.js";
import { InvestigationConflict, OperationsService } from "./service.js";
import { alertDetail, alertScenarios } from "./alertContext.js";
import { NotificationConflict, recipientRuleSchema, ReportNotifications, retryPolicySchema } from "./reportNotifications.js";
import { NotificationRetryScheduler } from "./notificationRetryScheduler.js";
import { moduleContent, moduleShell } from "../navigation/shell.js";

export function registerAlertCenter(app: express.Express, service: OperationsService,
  notifications = new ReportNotifications(process.env.RCA_NOTIFICATION_DATA_FILE ?? service.storagePath + ".notifications")) {
  service.onAlertCompleted(run => {
    const record = notifications.automatic(run.owner, alertDetail(run));
    return { status: record.status, recordId: record.id, reason: record.reason, updatedAt: record.time };
  });
  app.locals.notificationRetryScheduler = new NotificationRetryScheduler(service, notifications);
  const detail = (run: Parameters<typeof alertDetail>[0]) => ({ ...alertDetail(run), retryProgress: {
    ...notifications.progress(run.owner, run.id), ...(run.alertState?.status === "resolved" ? { state: "cancelled", due: false, nextAt: null } : {}),
  }, investigations: service.investigations(run.owner, run.id).map(item => ({ id: item.id, startedAt: item.startedAt, status: item.status })) });
  app.get("/alert-center", (req, res) => res.send(moduleShell("告警中心", "/alert-center", "/alert-center/content", req.originalUrl)));
  app.get("/alert-center/content", (_req, res) => res.send(moduleContent("public/alerts/index.html")));
  app.use("/alert-center/assets", express.static(resolve("public/alerts"), { index: false, dotfiles: "deny" }));
  const router = express.Router();
  const requestKey = z.string().trim().min(1).max(100).refine(value => !/^(auto:|auto-retry:|blocked:)/.test(value));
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
  router.get("/", (_req, res) => res.json({ mode: "mock", alerts: service.latestAlerts(res.locals.user.userId).map(detail) }));
  router.post("/demo", async (_req, res, next) => {
    try { await seed(res.locals.user); res.status(201).json({ mode: "mock" }); } catch (error) { next(error); }
  });
  router.get("/notification-rules", (_req, res) => res.json({ rules: notifications.rules(res.locals.user.userId), mode: "mock" }));
  router.post("/notification-rules", (req, res, next) => {
    try { res.status(201).json(notifications.put(res.locals.user.userId, recipientRuleSchema.parse(req.body))); } catch (error) { next(error); }
  });
  router.put("/notification-rules/:ruleId", (req, res, next) => {
    try {
      const rule = notifications.put(res.locals.user.userId, recipientRuleSchema.parse(req.body), req.params.ruleId);
      if (!rule) { res.sendStatus(404); return; } res.json(rule);
    } catch (error) { next(error); }
  });
  router.delete("/notification-rules/:ruleId", (req, res) => {
    res.sendStatus(notifications.remove(res.locals.user.userId, req.params.ruleId) ? 204 : 404);
  });
  router.get("/notification-records", (_req, res) => res.json({ records: notifications.records(res.locals.user.userId), mode: "mock" }));
  router.get("/notification-retry-policy", (_req, res) => res.json(notifications.retryPolicy(res.locals.user.userId)));
  router.put("/notification-retry-policy", (req, res, next) => {
    try { res.json(notifications.setRetryPolicy(res.locals.user.userId, retryPolicySchema.parse(req.body))); }
    catch (error) { next(error); }
  });
  router.get("/notification-simulation", (_req, res) => res.json({ mode: notifications.simulation(res.locals.user.userId) }));
  router.put("/notification-simulation", (req, res, next) => {
    try {
      const { mode } = z.object({ mode: z.enum(["success", "fail_once", "always_fail"]) }).strict().parse(req.body);
      res.json({ mode: notifications.setSimulation(res.locals.user.userId, mode) });
    } catch (error) { next(error); }
  });
  router.post("/:id/notification-records/:recordId/retry", (req, res, next) => {
    try {
      const run = service.get(res.locals.user.userId, req.params.id);
      if (!run || run.source !== "alert") { res.sendStatus(404); return; }
      const { key } = z.object({ key: requestKey }).strict().parse(req.body);
      const result = notifications.retry(res.locals.user.userId, alertDetail(run), req.params.recordId, key);
      if (!result) { res.sendStatus(404); return; }
      if (!result.duplicate) service.updateNotification(run.owner, run.id, { status: result.record.duplicateOf ? "simulated" : result.record.status,
        recordId: result.record.duplicateOf ?? result.record.id, reason: result.record.reason, updatedAt: result.record.time });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      if (error instanceof NotificationConflict) { res.status(409).json({ detail: error.message }); return; } next(error);
    }
  });
  router.get("/:id/notification-preview", (req, res) => {
    const run = service.get(res.locals.user.userId, req.params.id);
    if (!run || run.source !== "alert") { res.sendStatus(404); return; }
    res.json(notifications.preview(res.locals.user.userId, alertDetail(run)));
  });
  router.post("/:id/reinvestigate", async (req, res, next) => {
    try {
      const original = service.get(res.locals.user.userId, req.params.id);
      if (!original || original.source !== "alert") { res.sendStatus(404); return; }
      if (original.alertState?.status === "resolved") throw new InvestigationConflict("已恢复告警请先重新打开，再发起调查");
      const input = z.object({ key: z.string().trim().min(1).max(100).optional() }).strict().parse(req.body);
      const run = await service.execute(res.locals.user, original.scenario, "alert", original.account, "重新调查模拟告警", { incidentId: original.incidentId ?? original.id, executionKey: input.key, clusterName: original.clusterName });
      res.status(run.status === "running" ? 202 : 201).json(detail(run));
    } catch (error) {
      if (error instanceof InvestigationConflict) { res.status(409).json({ detail: error.message }); return; } next(error);
    }
  });
  router.put("/:id/state", (req, res, next) => {
    try {
      const input = z.object({ status: z.enum(["firing", "acknowledged", "resolved"]), reason: z.string().trim().min(1).max(1000) }).strict().parse(req.body);
      const run = service.setAlertState(res.locals.user.userId, req.params.id, input.status, input.reason, res.locals.user.userId);
      if (!run) { res.sendStatus(404); return; }
      app.locals.notificationRetryScheduler.tick();
      res.json(detail(run));
    } catch (error) { next(error); }
  });
  router.post("/:id/notifications", (req, res, next) => {
    try {
      const run = service.get(res.locals.user.userId, req.params.id);
      if (!run || run.source !== "alert") { res.sendStatus(404); return; }
      const { key, previewHash } = z.object({ key: requestKey, previewHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(req.body);
      const result = notifications.send(res.locals.user.userId, alertDetail(run), key, previewHash);
      if (!result.duplicate) service.updateNotification(run.owner, run.id, { status: result.record.duplicateOf ? "simulated" : result.record.status,
        recordId: result.record.duplicateOf ?? result.record.id, reason: result.record.reason, updatedAt: result.record.time });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      if (error instanceof NotificationConflict) { res.status(409).json({ detail: error.message }); return; }
      next(error);
    }
  });
  router.get("/:id", (req, res) => {
    const run = service.get(res.locals.user.userId, req.params.id);
    if (!run || run.source !== "alert") { res.sendStatus(404); return; }
    res.json(detail(run));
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
