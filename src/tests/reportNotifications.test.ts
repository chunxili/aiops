import { afterEach, expect, it, vi } from "vitest";
import express from "express";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationsService } from "../operations/service.js";
import { ReportNotifications } from "../operations/reportNotifications.js";
import { registerAlertCenter } from "../operations/alertRoutes.js";
import { alertDetail } from "../operations/alertContext.js";
import { NotificationRetryScheduler } from "../operations/notificationRetryScheduler.js";
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function fixture(test: (base: string, storage: string, operations: OperationsService, notifications: ReportNotifications) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "rca-notifications-")), storage = join(dir, "notifications.json");
  const operations = new OperationsService(join(dir, "runs.json"));
  const notifications = new ReportNotifications(storage);
  const app = express(); app.use(express.json()); registerAlertCenter(app, operations, notifications);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(422).json({ detail: String(error) }));
  const server = app.listen(0);
  try {
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No port");
    await test("http://127.0.0.1:" + address.port + "/api/alert-center", storage, operations, notifications);
  } finally { server.close(); rmSync(dir, { recursive: true }); }
}
const rule = { name: "生产严重", account: "wallpaper-prd", severity: "critical", recipients: ["oncall@example.com"], enabled: true } satisfies Parameters<ReportNotifications["put"]>[1];
const user = { userId: "alice", username: "alice", groups: [], roles: [], modulePermissions: ["AIOps", "Alert", "EKS", "Log"] };
function request(base: string, path: string, method = "GET", body?: unknown, user = "alice") {
  return fetch(base + path, { method, headers: { "Content-Type": "application/json", "x-user-id": user }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function seed(base: string) {
  await request(base, "/demo", "POST", {});
  return (await (await request(base, "/")).json()).alerts;
}

it("completes RCA, automatic failure, exhausted retries, owner acknowledgement, makeup and resolution as one workflow", async () => {
  await fixture(async (base, storage, operations, notifications) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await request(base, "/notification-rules", "POST", rule);
    await request(base, "/notification-retry-policy", "PUT", { enabled: true, intervalSeconds: 1, maxRetries: 1 });
    await request(base, "/notification-simulation", "PUT", { mode: "always_fail" });
    const run = await operations.execute(user, "release_change", "alert", "wallpaper-prd", "分析发布异常");
    expect(run.result?.rca_report?.hypotheses.some(h => h.explanation.includes("最近发布"))).toBe(true);
    vi.setSystemTime(Date.now() + 1000);
    new NotificationRetryScheduler(operations, notifications).tick();
    let detail = await (await request(base, "/" + run.id)).json();
    expect(detail.notification.status).toBe("manual_required");
    expect(detail.retryProgress).toMatchObject({ used: 1, state: "exhausted", nextAt: null });
    expect((await request(base, "/" + run.id + "/chat", "POST", { message: "还有哪些证据不足？" })).status).toBe(200);
    expect((await request(base, "/" + run.id + "/state", "PUT", { status: "acknowledged", reason: "SRE 已接手" })).status).toBe(200);
    await request(base, "/notification-simulation", "PUT", { mode: "success" });
    const preview = await (await request(base, "/" + run.id + "/notification-preview")).json();
    const send = { key: "complete-makeup", previewHash: preview.previewHash };
    expect((await request(base, "/" + run.id + "/notifications", "POST", send)).status).toBe(201);
    expect((await request(base, "/" + run.id + "/notifications", "POST", send)).status).toBe(200);
    detail = await (await request(base, "/" + run.id + "/state", "PUT", { status: "resolved", reason: "演示复查完成，人工标记恢复" })).json();
    expect(detail.state).toBe("resolved"); expect(detail.handlingHistory.map((e: { actor: string }) => e.actor)).toEqual(["alice", "alice"]);
    expect(detail.followUps).toHaveLength(1);
    expect(detail.retryProgress.state).toBe("cancelled");
    const restored = new ReportNotifications(storage), restarted = new OperationsService(operations.storagePath);
    registerAlertCenter(express(), restarted, restored); new NotificationRetryScheduler(restarted, restored).tick();
    expect(restored.records("alice")).toHaveLength(3);
    expect(restored.records("alice").filter(r => r.status === "simulated")).toHaveLength(1);
    expect(restarted.get("alice", run.id)?.alertState?.status).toBe("resolved");
  });
});

it("cancels pending retries on human resolution, audits once, and prevents cross-user state changes", async () => {
  await fixture(async (base, _storage, operations, notifications) => {
    notifications.put("alice", rule); notifications.setSimulation("alice", "always_fail");
    const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    const input = { status: "resolved", reason: "已人工核实恢复" };
    expect((await request(base, "/" + run.id + "/state", "PUT", input, "bob")).status).toBe(404);
    expect((await request(base, "/" + run.id + "/state", "PUT", { ...input, reason: " " })).status).toBe(422);
    await request(base, "/" + run.id + "/state", "PUT", input);
    await request(base, "/" + run.id + "/state", "PUT", input);
    const detail = await (await request(base, "/" + run.id)).json();
    expect(detail.handlingHistory).toHaveLength(1);
    expect(notifications.records("alice")[0]).toMatchObject({ trigger: "cancelled", cancelled: true, status: "skipped" });
    new NotificationRetryScheduler(operations, notifications).tick(Date.now() + 3600_000);
    expect(notifications.records("alice")).toHaveLength(2);
    expect((await request(base, "/" + run.id + "/reinvestigate", "POST", {})).status).toBe(409);
    expect((await request(base, "/" + run.id + "/state", "PUT", { status: "firing", reason: "新证据表明需继续调查" })).status).toBe(200);
  });
});

it("deduplicates concurrent investigation requests and groups report versions under one alert", async () => {
  await fixture(async (base, _storage, operations, notifications) => {
    const alerts = await seed(base), root = alerts.find((a: { scenario: string }) => a.scenario === "release_change");
    const responses = await Promise.all([request(base, "/" + root.id + "/reinvestigate", "POST", { key: "rerun-once" }), request(base, "/" + root.id + "/reinvestigate", "POST", { key: "rerun-once" })]);
    const versions = await Promise.all(responses.map(r => r.json()));
    expect(versions[0].id).toBe(versions[1].id);
    expect((await (await request(base, "/")).json()).alerts).toHaveLength(4);
    const latest = await (await request(base, "/" + versions[0].id)).json();
    expect(latest.investigations).toHaveLength(2); expect(latest.incidentId).toBe(root.id);
    expect(new OperationsService(operations.storagePath).latestAlerts("alice")).toHaveLength(4);
    expect(notifications.records("alice")).toHaveLength(5);
    const other = alerts.find((a: { id: string }) => a.id !== root.id);
    expect((await request(base, "/" + other.id + "/reinvestigate", "POST", { key: "rerun-once" })).status).toBe(409);
  });
});

it("stops stale investigation retries when a replacement report is created", async () => {
  await fixture(async (base, _storage, operations, notifications) => {
    notifications.put("alice", rule); notifications.setSimulation("alice", "always_fail");
    const first = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    await request(base, "/" + first.id + "/reinvestigate", "POST", { key: "replace" });
    new NotificationRetryScheduler(operations, notifications).tick();
    expect(notifications.progress("alice", first.id).state).toBe("cancelled");
    expect(operations.latestAlerts("alice")).toHaveLength(1);
  });
});

it("rolls back configuration after storage failure and isolates unusual identity keys", async () => {
  await fixture(async (_base, storage, _operations, notifications) => {
    notifications.put("alice", rule);
    notifications.setRetryPolicy("__proto__", { enabled: false, intervalSeconds: 10, maxRetries: 0 });
    notifications.setSimulation("__proto__", "always_fail");
    expect(new ReportNotifications(storage).simulation("__proto__")).toBe("always_fail");
    expect(notifications.retryPolicy("bob").enabled).toBe(true);
    mkdirSync(storage + ".tmp");
    try {
      expect(() => notifications.setRetryPolicy("alice", { enabled: false, intervalSeconds: 1, maxRetries: 0 })).toThrow();
      expect(notifications.retryPolicy("alice").enabled).toBe(true);
      expect(() => notifications.setSimulation("alice", "always_fail")).toThrow();
      expect(notifications.simulation("alice")).toBe("success");
      expect(() => notifications.put("alice", { ...rule, name: "保存失败" }, notifications.rules("alice")[0].id)).toThrow();
      expect(notifications.rules("alice")[0].name).toBe(rule.name);
    } finally { rmSync(storage + ".tmp", { recursive: true }); }
  });
});

it("does not send a report if the alert is resolved while RCA is still running", async () => {
  await fixture(async (_base, _storage, operations, notifications) => {
    notifications.put("alice", rule);
    const pending = operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    const run = operations.latestAlerts("alice")[0];
    operations.setAlertState("alice", run.id, "resolved", "人工确认恢复", "alice");
    await pending;
    expect(run.result?.rca_report).toBeDefined();
    expect(notifications.records("alice")).toHaveLength(0);
  });
});

it("does not expose an unpersisted handling or notification state after a write failure", async () => {
  await fixture(async (_base, _storage, operations) => {
    const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    const before = structuredClone(run.notification);
    mkdirSync(operations.storagePath + ".tmp");
    try {
      expect(() => operations.setAlertState("alice", run.id, "resolved", "标记恢复", "alice")).toThrow();
      expect(run.alertState).toBeUndefined();
      expect(() => operations.updateNotification("alice", run.id, { status: "manual_required", reason: "失败", updatedAt: new Date().toISOString() })).toThrow();
      expect(run.notification).toEqual(before);
    } finally { rmSync(operations.storagePath + ".tmp", { recursive: true }); }
  });
});

it("automatically retries only when due and the timer stops after success", async () => {
  await fixture(async (_base, _storage, operations, notifications) => {
    vi.useFakeTimers();
    notifications.put("alice", rule as Parameters<ReportNotifications["put"]>[1]);
    notifications.setRetryPolicy("alice", { enabled: true, intervalSeconds: 2, maxRetries: 2 });
    notifications.setSimulation("alice", "fail_once");
    const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    const scheduler = new NotificationRetryScheduler(operations, notifications);
    scheduler.start(); scheduler.start();
    try {
      await vi.advanceTimersByTimeAsync(1999);
      expect(notifications.records("alice")).toHaveLength(1);
      expect(notifications.progress("alice", run.id).state).toBe("waiting");
      await vi.advanceTimersByTimeAsync(501);
      expect(notifications.records("alice")).toHaveLength(2);
      expect(notifications.records("alice")[0]).toMatchObject({ trigger: "auto_retry", status: "simulated", attempt: 2 });
      expect(run.notification?.status).toBe("simulated");
      expect(notifications.progress("alice", run.id)).toMatchObject({ state: "succeeded", used: 1, nextAt: null });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(notifications.records("alice")).toHaveLength(2);
    } finally { scheduler.stop(); }
  });
});

it("persists retry budgets across restart and requires human handling at the configured maximum", async () => {
  await fixture(async (_base, storage, operations, notifications) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    notifications.put("alice", rule as Parameters<ReportNotifications["put"]>[1]);
    notifications.setRetryPolicy("alice", { enabled: true, intervalSeconds: 1, maxRetries: 2 });
    notifications.setSimulation("alice", "always_fail");
    const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    vi.setSystemTime(Date.now() + 1000);
    new NotificationRetryScheduler(operations, notifications).tick();
    const restoredOps = new OperationsService(operations.storagePath), restored = new ReportNotifications(storage);
    const scheduler = new NotificationRetryScheduler(restoredOps, restored);
    expect(restored.progress("alice", run.id)).toMatchObject({ used: 1, state: "waiting" });
    vi.setSystemTime(Date.now() + 1000); scheduler.tick(); scheduler.tick();
    expect(restored.records("alice")).toHaveLength(3);
    expect(restored.progress("alice", run.id)).toMatchObject({ used: 2, state: "exhausted", nextAt: null });
    expect(restoredOps.get("alice", run.id)?.notification?.status).toBe("manual_required");
    vi.setSystemTime(Date.now() + 60_000); scheduler.tick();
    expect(restored.records("alice")).toHaveLength(3);
    restored.setSimulation("alice", "success");
    const detail = alertDetail(restoredOps.get("alice", run.id)!);
    restored.send("alice", detail, "human-makeup", restored.preview("alice", detail).previewHash);
    scheduler.tick();
    expect(restoredOps.get("alice", run.id)?.notification?.status).toBe("simulated");
  });
});

it("pauses retries when disabled and stops for human review when recipient rules change", async () => {
  await fixture(async (_base, _storage, operations, notifications) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = notifications.put("alice", rule as Parameters<ReportNotifications["put"]>[1])!;
    notifications.setRetryPolicy("alice", { enabled: false, intervalSeconds: 1, maxRetries: 2 });
    notifications.setSimulation("alice", "always_fail");
    const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    const scheduler = new NotificationRetryScheduler(operations, notifications);
    vi.setSystemTime(Date.now() + 60_000); scheduler.tick();
    expect(notifications.records("alice")).toHaveLength(1);
    expect(notifications.progress("alice", run.id).state).toBe("paused");
    notifications.put("alice", { ...rule, recipients: ["changed@example.com"] }, config.id);
    notifications.setRetryPolicy("alice", { enabled: true, intervalSeconds: 1, maxRetries: 2 });
    scheduler.tick();
    expect(notifications.progress("alice", run.id).state).toBe("manual_required");
    expect(notifications.records("alice")[0]).toMatchObject({ requiresManual: true, status: "skipped" });
    expect(run.notification?.status).toBe("manual_required");
    scheduler.tick(); expect(notifications.records("alice")).toHaveLength(2);
  });
});

it("recovers a retry persisted before notification status update without another delivery", async () => {
  await fixture(async (_base, storage, operations, notifications) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    notifications.put("alice", rule as Parameters<ReportNotifications["put"]>[1]);
    notifications.setRetryPolicy("alice", { enabled: true, intervalSeconds: 1, maxRetries: 2 });
    notifications.setSimulation("alice", "fail_once");
    const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    vi.setSystemTime(Date.now() + 1000);
    const spy = vi.spyOn(operations, "updateNotification").mockImplementationOnce(() => { throw new Error("crash window"); });
    new NotificationRetryScheduler(operations, notifications).tick(); spy.mockRestore();
    const restoredOps = new OperationsService(operations.storagePath), restored = new ReportNotifications(storage);
    new NotificationRetryScheduler(restoredOps, restored).tick();
    expect(restored.records("alice")).toHaveLength(2);
    expect(restored.records("alice").filter(r => r.status === "simulated")).toHaveLength(1);
    expect(restoredOps.get("alice", run.id)?.notification?.status).toBe("simulated");
  });
});

it("validates retry policy and keeps policies and scheduler identities owner scoped", async () => {
  await fixture(async base => {
    expect((await request(base, "/notification-retry-policy", "PUT", { enabled: true, intervalSeconds: 1, maxRetries: 0 })).status).toBe(200);
    expect((await (await request(base, "/notification-retry-policy", "GET", undefined, "bob")).json()).maxRetries).toBe(3);
    for (const input of [{ enabled: true, intervalSeconds: 0, maxRetries: 2 }, { enabled: true, intervalSeconds: 1, maxRetries: 11 }, { enabled: true, intervalSeconds: 1.5, maxRetries: 2 }]) {
      expect((await request(base, "/notification-retry-policy", "PUT", input)).status).toBe(422);
    }
  });
});

it("automatically sends after completed RCA using account and severity rules, while refresh and demo retries never resend", async () => {
  await fixture(async base => {
    await request(base, "/notification-rules", "POST", rule);
    const alerts = await seed(base);
    expect(alerts.filter((a: { notification: { status: string } }) => a.notification.status === "simulated")).toHaveLength(2);
    expect(alerts.filter((a: { notification: { status: string } }) => a.notification.status === "skipped")).toHaveLength(2);
    await Promise.all([request(base, "/demo", "POST", {}), request(base, "/demo", "POST", {}), request(base, "/")]);
    const { records } = await (await request(base, "/notification-records")).json();
    expect(records).toHaveLength(4);
    expect(records.every((r: { trigger: string }) => r.trigger === "automatic")).toBe(true);
    expect(records.filter((r: { status: string }) => r.status === "simulated").every((r: { account: string; severity: string; recipients: string[] }) =>
      r.account === "wallpaper-prd" && r.severity === "critical" && r.recipients.join() === "oncall@example.com")).toBe(true);
  });
});

it("recovers the completion-to-notification crash window on restart without duplicate records", async () => {
  await fixture(async (base, storage, operations) => {
    await request(base, "/notification-rules", "POST", rule);
    const alerts = await seed(base);
    const run = operations.get("alice", alerts.find((a: { scenario: string }) => a.scenario === "oom").id)!;
    delete run.notification;
    operations.feedback("alice", run.id, "helpful");
    const restarted = new OperationsService(operations.storagePath), saved = new ReportNotifications(storage);
    registerAlertCenter(express(), restarted, saved);
    expect(restarted.get("alice", run.id)?.notification?.status).toBe("simulated");
    expect(saved.records("alice")).toHaveLength(4);
    registerAlertCenter(express(), restarted, saved);
    expect(saved.records("alice")).toHaveLength(4);
  });
});

it("does not retroactively resend skipped reports after rule edits, but automatically sends a new investigation", async () => {
  await fixture(async base => {
    const alerts = await seed(base), alert = alerts.find((a: { scenario: string }) => a.scenario === "release_change");
    expect(alert.notification.status).toBe("skipped");
    await request(base, "/notification-rules", "POST", rule);
    await request(base, "/demo", "POST", {});
    const result = await request(base, "/" + alert.id + "/reinvestigate", "POST", {});
    expect(result.status).toBe(201);
    const latest = await result.json();
    expect(latest.id).not.toBe(alert.id); expect(latest.notification.status).toBe("simulated");
    expect((await (await request(base, "/notification-records")).json()).records).toHaveLength(5);
    expect((await request(base, "/" + alert.id + "/reinvestigate", "POST", {}, "bob")).status).toBe(404);
    expect((await request(base, "/" + alert.id + "/notifications", "POST", { key: "auto:forged", previewHash: "a".repeat(64) })).status).toBe(422);
  });
});

it("keeps RCA completed if notification fails and retries with the same automatic identity", async () => {
  await fixture(async (base, storage, operations, notifications) => {
    await request(base, "/notification-rules", "POST", rule);
    const spy = vi.spyOn(notifications, "automatic").mockImplementationOnce(() => { throw new Error("simulated storage error"); });
    try {
      const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查 OOM");
      expect(run.status).toBe("completed"); expect(run.result?.rca_report).toBeDefined();
      expect(run.notification?.status).toBe("failed");
      expect(new OperationsService(operations.storagePath).get("alice", run.id)?.notification?.status).toBe("failed");
      registerAlertCenter(express(), operations, notifications);
      expect(run.notification?.status).toBe("simulated");
      expect(new ReportNotifications(storage).records("alice")).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });
});

it("does not automatically send chat replies, follow-ups or failed RCA investigations", async () => {
  await fixture(async (_base, _storage, operations, notifications) => {
    await operations.execute(user, "oom", "chat", "wallpaper-prd", "查询");
    await operations.execute(user, "tool_failure", "alert", "wallpaper-prd", "排查");
    expect(notifications.records("alice")).toHaveLength(0);
    const alert = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    await operations.followUp(user, alert.id, "继续解释证据");
    expect(notifications.records("alice")).toHaveLength(1);
    expect(notifications.records("bob")).toHaveLength(0);
  });
});

it("reuses an identical prior manual delivery during automatic recovery", async () => {
  await fixture(async (base, _storage, operations, notifications) => {
    await request(base, "/notification-rules", "POST", rule);
    const legacy = new OperationsService(operations.storagePath + ".legacy");
    const run = await legacy.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    const detail = alertDetail(run), preview = notifications.preview("alice", detail);
    const manual = notifications.send("alice", detail, "old-manual-send", preview.previewHash).record;
    registerAlertCenter(express(), legacy, notifications);
    expect(notifications.records("alice")).toHaveLength(1);
    expect(run.notification?.recordId).toBe(manual.id);
    expect(run.notification?.reason).toContain("去重");
  });
});

it("records automatic failure and concurrent retry outcomes without duplicate deliveries or stale status regression", async () => {
  await fixture(async (base, _storage, operations) => {
    await request(base, "/notification-rules", "POST", rule);
    await request(base, "/notification-simulation", "PUT", { mode: "fail_once" });
    const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    expect(run.status).toBe("completed"); expect(run.notification?.status).toBe("failed");
    const initial = (await (await request(base, "/notification-records")).json()).records[0];
    expect(initial).toMatchObject({ trigger: "automatic", status: "failed", attempt: 1 });
    expect((await (await request(base, "/notification-simulation")).json()).mode).toBe("success");
    const retryPath = "/" + run.id + "/notification-records/" + initial.id + "/retry";
    const results = await Promise.all([request(base, retryPath, "POST", { key: "retry-once" }), request(base, retryPath, "POST", { key: "retry-once" })]);
    expect(results.map(r => r.status).sort()).toEqual([200, 201]);
    let records = (await (await request(base, "/notification-records")).json()).records;
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ parentId: initial.id, attempt: 2, trigger: "retry", status: "simulated" });
    const dedup = await (await request(base, retryPath, "POST", { key: "another-click" })).json();
    expect(dedup.record.status).toBe("skipped"); expect(dedup.record.duplicateOf).toBe(records[0].id);
    expect((await (await request(base, "/" + run.id)).json()).notification.status).toBe("simulated");
    // Replaying an older failure response must not regress the successful state.
    const preview = await (await request(base, "/" + run.id + "/notification-preview")).json();
    await request(base, "/" + run.id + "/notifications", "POST", { key: "auto:" + run.id, previewHash: preview.previewHash });
    records = (await (await request(base, "/notification-records")).json()).records;
    expect(records.filter((r: { status: string }) => r.status === "simulated")).toHaveLength(1);
    expect((await request(base, retryPath, "POST", { key: "bob" }, "bob")).status).toBe(404);
  });
});

it("preserves every failed attempt and retry lineage after restart, then allows manual makeup without resending successes", async () => {
  await fixture(async (base, storage, operations) => {
    await request(base, "/notification-rules", "POST", rule);
    await request(base, "/notification-simulation", "PUT", { mode: "always_fail" });
    const run = await operations.execute(user, "release_change", "alert", "wallpaper-prd", "排查");
    let record = (await (await request(base, "/notification-records")).json()).records[0];
    const retry = await (await request(base, "/" + run.id + "/notification-records/" + record.id + "/retry", "POST", { key: "retry-failed" })).json();
    expect(retry.record).toMatchObject({ status: "failed", attempt: 2, parentId: record.id });
    record = retry.record;
    const persisted = new ReportNotifications(storage);
    expect(persisted.records("alice")).toHaveLength(2); expect(persisted.simulation("alice")).toBe("always_fail");
    registerAlertCenter(express(), operations, persisted);
    expect(persisted.records("alice")).toHaveLength(2);
    await request(base, "/notification-simulation", "PUT", { mode: "success" });
    const preview = await (await request(base, "/" + run.id + "/notification-preview")).json();
    const makeup = await (await request(base, "/" + run.id + "/notifications", "POST", { key: "makeup", previewHash: preview.previewHash })).json();
    expect(makeup.record).toMatchObject({ trigger: "manual", status: "simulated", attempt: 3 });
    const replay = await request(base, "/" + run.id + "/notification-records/" + record.parentId + "/retry", "POST", { key: "retry-failed" });
    expect(replay.status).toBe(200);
    expect((await (await request(base, "/" + run.id)).json()).notification.status).toBe("simulated");
    const duplicate = await (await request(base, "/" + run.id + "/notifications", "POST", { key: "makeup-again", previewHash: preview.previewHash })).json();
    expect(duplicate.record).toMatchObject({ status: "skipped", duplicateOf: makeup.record.id, attempt: 4 });
  });
});

it("requires a fresh makeup preview when rules change, and rejects retries of non-failed or foreign records", async () => {
  await fixture(async (base, _storage, operations) => {
    const config = await (await request(base, "/notification-rules", "POST", rule)).json();
    await request(base, "/notification-simulation", "PUT", { mode: "fail_once" });
    const run = await operations.execute(user, "oom", "alert", "wallpaper-prd", "排查");
    const failed = (await (await request(base, "/notification-records")).json()).records[0];
    await request(base, "/notification-rules/" + config.id, "PUT", { ...rule, recipients: ["new@example.com"] });
    const path = "/" + run.id + "/notification-records/" + failed.id + "/retry";
    expect((await request(base, path, "POST", { key: "old-rules" })).status).toBe(409);
    const preview = await (await request(base, "/" + run.id + "/notification-preview")).json();
    const makeup = await (await request(base, "/" + run.id + "/notifications", "POST", { key: "changed", previewHash: preview.previewHash })).json();
    expect(makeup.record.recipients).toEqual(["new@example.com"]);
    expect((await request(base, "/" + run.id + "/notification-records/" + makeup.record.id + "/retry", "POST", { key: "bad" })).status).toBe(409);
    expect((await request(base, "/notification-simulation", "PUT", { mode: "invalid" })).status).toBe(422);
    expect((await (await request(base, "/notification-simulation", "GET", undefined, "bob")).json()).mode).toBe("success");
  });
});

it("matches account AND severity, merges wildcard rules, ignores disabled rules and deduplicates email addresses", async () => {
  await fixture(async base => {
    const alerts = await seed(base);
    await request(base, "/notification-rules", "POST", { ...rule, recipients: [" OnCall@example.com ", "oncall@example.com"] });
    await request(base, "/notification-rules", "POST", { ...rule, name: "通用严重", account: "*", recipients: ["oncall@example.com", "sre@example.com"] });
    await request(base, "/notification-rules", "POST", { ...rule, name: "停用", enabled: false, recipients: ["disabled@example.com"] });
    const prd = alerts.find((a: { scenario: string }) => a.scenario === "release_change");
    const preview = await (await request(base, "/" + prd.id + "/notification-preview")).json();
    expect(preview.recipients).toEqual(["oncall@example.com", "sre@example.com"]);
    expect(preview.matchedRuleIds).toHaveLength(2);
    expect(preview.body).toContain("RENDER_ENDPOINT");
    expect(preview.body).toContain("证据："); expect(preview.body).toContain("发布与故障时间线");
    const warning = alerts.find((a: { scenario: string }) => a.scenario === "missing");
    expect((await (await request(base, "/" + warning.id + "/notification-preview")).json()).readiness).toBe("no_recipients");
    const stg = alerts.find((a: { scenario: string }) => a.scenario === "crashloop");
    const stgPreview = await (await request(base, "/" + stg.id + "/notification-preview")).json();
    expect(stgPreview.recipients).toEqual(["oncall@example.com", "sre@example.com"]);
    expect(stgPreview.matchedRuleIds).toHaveLength(1);
  });
});

it("persists immutable simulated delivery snapshots, deduplicates retries and rejects changed previews", async () => {
  await fixture(async (base, storage) => {
    const alerts = await seed(base), alert = alerts.find((a: { scenario: string }) => a.scenario === "release_change");
    const config = await (await request(base, "/notification-rules", "POST", rule)).json();
    const preview = await (await request(base, "/" + alert.id + "/notification-preview")).json();
    const input = { key: "send-1", previewHash: preview.previewHash };
    const response = await request(base, "/" + alert.id + "/notifications", "POST", input);
    expect(response.status).toBe(201);
    const first = await response.json(); expect(first.record.status).toBe("simulated"); expect(first.record.mode).toBe("mock");
    expect(first.record.body).toContain("未投递邮件");
    expect((await request(base, "/" + alert.id + "/notifications", "POST", input)).status).toBe(200);
    await request(base, "/notification-rules/" + config.id, "PUT", { ...rule, recipients: ["new@example.com"] });
    expect((await request(base, "/" + alert.id + "/notifications", "POST", { ...input, key: "send-2" })).status).toBe(409);
    expect((await request(base, "/" + alerts.find((a: { scenario: string }) => a.scenario === "oom").id + "/notifications", "POST", input)).status).toBe(409);
    const restored = new ReportNotifications(storage);
    const manual = restored.records("alice").filter(record => record.trigger !== "automatic");
    expect(manual).toHaveLength(1);
    expect(manual[0].recipients).toEqual(["oncall@example.com"]);
    expect(restored.rules("alice")[0].recipients).toEqual(["new@example.com"]);
    expect((await (await request(base, "/notification-records")).json()).records[0].body).toBe(first.record.body);
    await request(base, "/notification-rules/" + config.id, "PUT", { ...rule, enabled: false });
    const disabled = await (await request(base, "/" + alert.id + "/notification-preview")).json();
    expect(disabled.readiness).toBe("no_recipients");
  });
});

it("records skipped sends for absent recipients or unavailable RCA and accepts evidence-insufficient reports", async () => {
  await fixture(async (base, _storage, operations) => {
    const alerts = await seed(base), alert = alerts.find((a: { scenario: string }) => a.scenario === "missing");
    let preview = await (await request(base, "/" + alert.id + "/notification-preview")).json();
    const skipped = await (await request(base, "/" + alert.id + "/notifications", "POST", { key: "skip", previewHash: preview.previewHash })).json();
    expect(skipped.record.status).toBe("skipped"); expect(skipped.record.reason).toContain("无匹配");
    await request(base, "/notification-rules", "POST", { ...rule, account: "wallpaper-stg", severity: "warning" });
    preview = await (await request(base, "/" + alert.id + "/notification-preview")).json();
    expect(preview.readiness).toBe("ready"); expect(preview.body).toContain("insufficient_evidence");
    const failed = await operations.execute({ userId: "alice", username: "alice", groups: [], roles: [], modulePermissions: ["AIOps", "Alert", "EKS", "Log"] }, "tool_failure", "alert", "wallpaper-stg", "排查");
    preview = await (await request(base, "/" + failed.id + "/notification-preview")).json();
    expect(preview.readiness).toBe("report_unavailable");
    const result = await (await request(base, "/" + failed.id + "/notifications", "POST", { key: "failed-report", previewHash: preview.previewHash })).json();
    expect(result.record.reason).toContain("尚无 RCA");
  });
});

it("validates rule inputs and isolates rules, previews, records and mutations by owner", async () => {
  await fixture(async base => {
    const alerts = await seed(base), alert = alerts[0];
    const config = await (await request(base, "/notification-rules", "POST", rule)).json();
    for (const invalid of [{ ...rule, recipients: [] }, { ...rule, recipients: ["not-an-email"] }, { ...rule, account: "unauthorized" }, { ...rule, recipients: ["ops@example.com\r\nBcc: x@example.com"] }]) {
      expect((await request(base, "/notification-rules", "POST", invalid)).status).toBe(422);
    }
    expect((await (await request(base, "/notification-rules", "GET", undefined, "bob")).json()).rules).toEqual([]);
    expect((await request(base, "/notification-rules/" + config.id, "PUT", rule, "bob")).status).toBe(404);
    expect((await request(base, "/notification-rules/" + config.id, "DELETE", undefined, "bob")).status).toBe(404);
    expect((await request(base, "/" + alert.id + "/notification-preview", "GET", undefined, "bob")).status).toBe(404);
    expect((await request(base, "/" + alert.id + "/notifications", "POST", { key: "x", previewHash: "a".repeat(64) }, "bob")).status).toBe(404);
    expect((await (await request(base, "/notification-records", "GET", undefined, "bob")).json()).records).toEqual([]);
    expect((await request(base, "/notification-rules/" + config.id, "DELETE")).status).toBe(204);
    expect((await (await request(base, "/notification-rules")).json()).rules).toEqual([]);
    expect((await fetch(base + "/notification-rules", { headers: { "x-module-permissions": "AIOps" } })).status).toBe(403);
  });
});
