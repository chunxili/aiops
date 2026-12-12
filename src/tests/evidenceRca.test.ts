import { describe, it, expect } from "vitest";
import { deriveRca } from "../agent/evidenceRca.js";
import { scenarioTools, OperationsService } from "../operations/service.js";
import { MockAwsProvider } from "../integrations/aws/provider.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "../schemas/agent.js";
import express from "express";
import { registerOperations } from "../operations/routes.js";

async function evidence(scenario: "capacity" | "healthy" | "missing") {
  return Promise.all(scenarioTools(scenario, "wallpaper-prd").map(async definition => ({
    name: definition.manifest.name, result: await definition.handler(new MockAwsProvider()),
  })));
}
describe("evidence based RCA", () => {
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
