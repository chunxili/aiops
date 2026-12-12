import { describe, it, expect } from "vitest";
import { deriveRca } from "../agent/evidenceRca.js";
import { scenarioTools, OperationsService, type Scenario } from "../operations/service.js";
import { MockAwsProvider } from "../integrations/aws/provider.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "../schemas/agent.js";
import express from "express";
import { registerOperations } from "../operations/routes.js";

async function evidence(scenario: Scenario) {
  return Promise.all(scenarioTools(scenario, "wallpaper-prd").map(async definition => ({
    name: definition.manifest.name, result: await definition.handler(new MockAwsProvider()),
  })));
}
describe("evidence based RCA", () => {
  it("identifies explicit OOMKilled without inventing CPU shortages", async () => {
    const report = deriveRca(await evidence("oom"));
    expect(report.hypotheses.some(h => h.explanation.includes("OOMKilled"))).toBe(true);
    expect(report.hypotheses.some(h => h.explanation.includes("CPU"))).toBe(false);
  });
  it("does not infer OOM from exit code 137 alone", async () => {
    const calls = await evidence("oom");
    const data = calls.find(c => c.name === "query_cluster_status")!.result.data;
    data.pods = [{ cluster: "render-cluster", namespace: "render", workload: "render-worker", state: "Running", exitCode: 137, firstFailureAt: new Date().toISOString() }];
    const report = deriveRca(calls);
    expect(report.hypotheses).toEqual([]);
    expect(report.missingEvidence.join()).toContain("137");
  });
  it("links crashing containers to scoped error logs", async () => {
    const report = deriveRca(await evidence("crashloop"));
    expect(report.hypotheses.some(h => h.explanation.includes("启动错误"))).toBe(true);
    expect(report.hypotheses.every(h => h.evidenceIds.every(id => report.facts.some(f => f.id === id)))).toBe(true);
  });
  it.each(["account_name", "namespace", "pod", "container", "timestamp"])("rejects mismatched crash log %s", async key => {
    const calls = await evidence("crashloop");
    const log = calls.find(c => c.name === "query_logs")!.result.data;
    if (key === "account_name") log.account_name = "other";
    else log.events = [{ cluster: "render-cluster", namespace: "render", workload: "render-worker", pod: "render-worker-7bd-abc", container: "worker", timestamp: new Date().toISOString(), level: "ERROR", [key]: "other" }];
    expect(deriveRca(calls).hypotheses).toEqual([]);
  });
  it("correlates matching releases without claiming proven causation", async () => {
    const report = deriveRca(await evidence("release_change"));
    const release = report.hypotheses.find(h => h.explanation.includes("最近发布"));
    expect(release?.evidenceIds).toHaveLength(2);
    expect(release?.limitations.join()).toContain("不能证明");
    expect(report.facts.some(f => f.observation.includes("RENDER_ENDPOINT"))).toBe(true);
  });
  it.each(["account_name", "namespace", "toImage", "deployedAt", "stale"])("rejects unrelated release %s", async key => {
    const calls = await evidence("release_change");
    const release = calls.find(c => c.name === "query_release_changes")!.result.data;
    if (key === "account_name") release.account_name = "other";
    else if (key === "stale") release.collectedAt = "2000-01-01";
    else release.changes = [{ cluster: "render-cluster", namespace: "render", workload: "render-worker", toImage: "render-worker:v2", deployedAt: new Date(Date.now() - 480000).toISOString(), [key]: key === "deployedAt" ? new Date().toISOString() : "other" }];
    expect(deriveRca(calls).hypotheses.some(h => h.explanation.includes("最近发布"))).toBe(false);
  });
  it("requires positive observations and matching scheduling events", async () => {
    const report = deriveRca(await evidence("capacity"));
    expect(report.status).toBe("hypothesis");
    expect(report.hypotheses[0].evidenceIds.length).toBe(2);
    const ids = report.facts.map(fact => fact.id);
    expect(report.hypotheses[0].evidenceIds.every(id => ids.includes(id))).toBe(true);
  });
  it("does not fabricate capacity problems for healthy data", async () => {
    const report = deriveRca(await evidence("healthy"));
    expect(report.status).toBe("no_anomaly");
    expect(report.hypotheses).toEqual([]);
  });
  it("does not infer CPU constraints from pending counts alone", async () => {
    expect(deriveRca(await evidence("missing")).status).toBe("insufficient_evidence");
  });
  it("rejects stale and empty evidence", async () => {
    const calls = await evidence("capacity");
    calls.forEach(call => { call.result.data.collectedAt = "2000-01-01T00:00:00Z"; });
    expect(deriveRca(calls).facts).toEqual([]);
    expect(deriveRca([]).status).toBe("insufficient_evidence");
  });
  it("does not associate scheduling events from a different cluster", async () => {
    const calls: ToolCall[] = await evidence("capacity");
    calls[1].result.data.events = [{ cluster: "other", reason: "FailedScheduling", message: "Insufficient cpu" }];
    expect(deriveRca(calls).hypotheses).toEqual([]);
  });
  it("does not classify missing result fields as healthy", async () => {
    const calls = await evidence("healthy");
    calls.forEach(call => { call.result.data = { collectedAt: new Date().toISOString() }; });
    expect(deriveRca(calls).status).toBe("insufficient_evidence");
  });
});

it("serves task APIs with owner isolation and validates scenarios", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiops-api-"));
  const app = express();
  app.use(express.json());
  registerOperations(app, new OperationsService(join(directory, "runs.json")));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(422).json({ detail: String(error) });
  });
  const server = app.listen(0);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test port");
    const base = "http://127.0.0.1:" + address.port + "/api/operations";
    const response = await fetch(base + "/runs", {
      method: "POST", headers: { "Content-Type": "application/json", "x-user-id": "alice" },
      body: JSON.stringify({ scenario: "missing", source: "alert", account: "wallpaper-prd", message: "查询" }),
    });
    expect(response.status).toBe(201);
    const run = await response.json();
    expect(run.result.rca_report.status).toBe("insufficient_evidence");
    expect((await fetch(base + "/runs/" + run.id, { headers: { "x-user-id": "bob" } })).status).toBe(404);
    expect((await fetch(base + "/runs", { headers: { "x-module-permissions": "Log" } })).status).toBe(403);
    const metrics = await fetch(base + "/metrics", { headers: { "x-user-id": "alice" } }).then(response => response.json());
    expect(metrics.insufficientEvidence).toBe(1);
  } finally {
    server.close();
    rmSync(directory, { recursive: true });
  }
});

it.each(["chat", "alert"] as const)("runs deployment correlation through shared %s Agent", async source => {
  const directory = mkdtempSync(join(tmpdir(), "aiops-release-"));
  try {
    const service = new OperationsService(join(directory, "runs.json"));
    const user = { userId: "alice", username: "alice", roles: [], groups: [], modulePermissions: ["AIOps", "Alert", "EKS", "Log"] };
    const run = await service.execute(user, "release_change", source, "wallpaper-prd", "关联最近发布分析崩溃");
    expect(run.status).toBe("completed");
    expect(run.events.some(e => e.step === "query_release_changes" && e.status === "completed")).toBe(true);
    expect(run.result?.rca_report?.hypotheses.some(h => h.explanation.includes("最近发布"))).toBe(true);
  } finally { rmSync(directory, { recursive: true }); }
});

it("records success, tool failures, feedback and persists user isolated runs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aiops-runs-"));
  const path = join(directory, "runs.json");
  const user = { userId: "alice", username: "alice", roles: [], groups: [], modulePermissions: ["AIOps", "Alert", "EKS", "Log"] };
  try {
    const service = new OperationsService(path);
    const healthy = await service.execute(user, "healthy", "chat", "wallpaper-stg", "查询");
    expect(healthy.result?.rca_report?.status).toBe("no_anomaly");
    expect(healthy.events.some(event => event.durationMs !== undefined)).toBe(true);
    const failed = await service.execute(user, "tool_failure", "alert", "wallpaper-prd", "排查");
    expect(failed.status).toBe("failed");
    expect(service.get("bob", healthy.id)).toBeUndefined();
    expect(service.feedback("bob", healthy.id, "helpful")).toBeUndefined();
    service.feedback("alice", healthy.id, "helpful");
    const restored = new OperationsService(path);
    expect(restored.metrics("alice")).toMatchObject({ total: 2, completed: 1, failed: 1, successRate: 0.5, helpful: 1, toolFailures: 1, tokens: null });
  } finally { rmSync(directory, { recursive: true }); }
});
