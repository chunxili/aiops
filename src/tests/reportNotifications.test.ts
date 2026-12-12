import { expect, it, vi } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationsService } from "../operations/service.js";
import { ReportNotifications } from "../operations/reportNotifications.js";
import { registerAlertCenter } from "../operations/alertRoutes.js";
import { alertDetail } from "../operations/alertContext.js";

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
const rule = { name: "生产严重", account: "wallpaper-prd", severity: "critical", recipients: ["oncall@example.com"], enabled: true };
const user = { userId: "alice", username: "alice", groups: [], roles: [], modulePermissions: ["AIOps", "Alert", "EKS", "Log"] };
function request(base: string, path: string, method = "GET", body?: unknown, user = "alice") {
  return fetch(base + path, { method, headers: { "Content-Type": "application/json", "x-user-id": user }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function seed(base: string) {
  await request(base, "/demo", "POST", {});
  return (await (await request(base, "/")).json()).alerts;
}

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
