import { afterEach, expect, it, vi } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationsService } from "../operations/service.js";
import { registerAlertCenter } from "../operations/alertRoutes.js";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

async function fixture(test: (base: string, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "aiops-alert-center-")), path = join(dir, "runs.json");
  const app = express(); app.use(express.json());
  registerAlertCenter(app, new OperationsService(path));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(422).json({ detail: String(error) }));
  const server = app.listen(0);
  try {
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No port");
    await test("http://127.0.0.1:" + address.port, path);
  } finally { server.close(); rmSync(dir, { recursive: true }); }
}
function post(base: string, path: string, body = {}, user = "alice") {
  return fetch(base + "/api/alert-center" + path, { method: "POST", headers: { "Content-Type": "application/json", "x-user-id": user }, body: JSON.stringify(body) });
}
function get(base: string, path: string, user = "alice") {
  return fetch(base + "/api/alert-center" + path, { headers: { "x-user-id": user } });
}

it("seeds four real shared-Agent mock investigations idempotently and shows evidence and chronological deployment changes", async () => {
  await fixture(async base => {
    expect((await get(base, "/")).status).toBe(200);
    await Promise.all([post(base, "/demo"), post(base, "/demo")]);
    const { alerts } = await (await get(base, "/")).json();
    expect(alerts).toHaveLength(4);
    await post(base, "/demo");
    expect((await (await get(base, "/")).json()).alerts.map((a: { id: string }) => a.id)).toEqual(alerts.map((a: { id: string }) => a.id));
    const release = alerts.find((a: { scenario: string }) => a.scenario === "release_change");
    expect(release.chatUrl).toBe("/agent-chat/demo/?alert=" + release.id);
    expect(release.report.hypotheses.some((h: { explanation: string }) => h.explanation.includes("最近发布"))).toBe(true);
    expect(release.timeline.map((e: { type: string }) => e.type)).toEqual(["release", "failure", "log", "report"]);
    expect(release.timeline[0].detail).toContain("RENDER_ENDPOINT");
    for (const event of release.timeline) for (const id of event.evidenceIds) expect(release.report.facts.some((f: { id: string }) => f.id === id)).toBe(true);
    expect(alerts.find((a: { scenario: string }) => a.scenario === "missing").rcaStatus).toBe("insufficient_evidence");
    expect((await fetch(base + "/alert-center")).status).toBe(200);
    expect((await fetch(base + "/alert-center/assets/report.js")).status).toBe(200);
  });
});

it("preserves evidence timestamps and owner-scoped follow-up history across reloads, without executing requested writes", async () => {
  await fixture(async (base, path) => {
    await post(base, "/demo");
    const { alerts } = await (await get(base, "/")).json();
    const alert = alerts.find((a: { scenario: string }) => a.scenario === "release_change");
    const response = await post(base, "/" + alert.id + "/chat", { message: "这次发布改了什么？" });
    expect(response.status).toBe(200);
    const answer = await response.json();
    expect(answer.answer).toContain("RENDER_ENDPOINT");
    expect(answer.tool_calls.find((c: { name: string }) => c.name === "query_release_changes").result.data.collectedAt).toBe(alert.report.facts.find((f: { tool: string }) => f.tool === "query_release_changes").collectedAt);
    expect((await post(base, "/" + alert.id + "/chat", { message: "直接回滚发布并扩容" })).status).toBe(200);
    const futureTime = Date.now() + 600_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(futureTime);
    const historical = await (await post(base, "/" + alert.id + "/chat", { message: "解释历史发布证据" })).json();
    vi.useRealTimers();
    expect(historical.answer).toContain("调查时点");
    expect(historical.rca_report.hypotheses.some((h: { explanation: string }) => h.explanation.includes("最近发布"))).toBe(true);
    const restored = new OperationsService(path).get("alice", alert.id)!;
    expect(restored.followUps).toHaveLength(3);
    expect(restored.followUps![1].answer).toContain("不会执行变更");
    expect((await (await get(base, "/" + alert.id)).json()).followUps).toHaveLength(3);
    expect((await get(base, "/" + alert.id, "bob")).status).toBe(404);
    expect((await post(base, "/" + alert.id + "/chat", { message: "查证据" }, "bob")).status).toBe(404);
    expect((await (await get(base, "/", "bob")).json()).alerts).toEqual([]);
    expect((await post(base, "/" + alert.id + "/chat", { message: " " })).status).toBe(422);
  });
});

it("requires all evidence module permissions, trusted identity and same-origin writes", async () => {
  await fixture(async base => {
    expect((await fetch(base + "/api/alert-center/", { headers: { "x-module-permissions": "AIOps,Alert" } })).status).toBe(403);
    expect((await fetch(base + "/api/alert-center/demo", { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    vi.stubEnv("AIOPS_TRUST_KEYCLOAK_PROXY", "true");
    expect((await fetch(base + "/api/alert-center/")).status).toBe(401);
    expect((await get(base, "/")).status).toBe(403);
    expect((await fetch(base + "/api/alert-center/", { headers: { "x-user-id": "alice", "x-module-permissions": "AIOps,Alert,EKS,Log" } })).status).toBe(200);
  });
});
