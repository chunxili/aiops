import { expect, it } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationsService } from "../operations/service.js";
import { ReportNotifications } from "../operations/reportNotifications.js";
import { registerAlertCenter } from "../operations/alertRoutes.js";

async function fixture(test: (base: string, storage: string, operations: OperationsService) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "rca-notifications-")), storage = join(dir, "notifications.json");
  const operations = new OperationsService(join(dir, "runs.json"));
  const app = express(); app.use(express.json()); registerAlertCenter(app, operations, new ReportNotifications(storage));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(422).json({ detail: String(error) }));
  const server = app.listen(0);
  try {
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No port");
    await test("http://127.0.0.1:" + address.port + "/api/alert-center", storage, operations);
  } finally { server.close(); rmSync(dir, { recursive: true }); }
}
const rule = { name: "生产严重", account: "wallpaper-prd", severity: "critical", recipients: ["oncall@example.com"], enabled: true };
function request(base: string, path: string, method = "GET", body?: unknown, user = "alice") {
  return fetch(base + path, { method, headers: { "Content-Type": "application/json", "x-user-id": user }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function seed(base: string) {
  await request(base, "/demo", "POST", {});
  return (await (await request(base, "/")).json()).alerts;
}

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
    expect(restored.records("alice")).toHaveLength(1);
    expect(restored.records("alice")[0].recipients).toEqual(["oncall@example.com"]);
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
