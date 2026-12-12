import { afterEach, expect, it, vi } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerModules } from "../modules/routes.js";
import { modules } from "../modules/catalog.js";
import { ModuleStore, normalizeCidr } from "../modules/store.js";
import { OperationsService } from "../operations/service.js";
import { registerAlertCenter } from "../operations/alertRoutes.js";

afterEach(() => vi.unstubAllEnvs());
async function fixture(test: (base: string, path: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "aiops-modules-")), path = join(directory, "modules.json");
  const app = express(), operations = new OperationsService(join(directory, "runs.json")); app.use(express.json());
  registerAlertCenter(app, operations); registerModules(app, operations, new ModuleStore(path));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(422).json({ detail: String(error) }));
  const server = app.listen(0);
  try { const address = server.address(); if (!address || typeof address === "string") throw new Error("No port"); await test("http://127.0.0.1:" + address.port, path); }
  finally { server.close(); rmSync(directory, { recursive: true }); }
}
const request = (base: string, path: string, method = "GET", body?: unknown, owner = "alice", permissions?: string) => fetch(base + "/api/modules" + path, {
  method, headers: { "Content-Type": "application/json", "x-user-id": owner, ...(permissions ? { "x-module-permissions": permissions } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
});
async function data(base: string, path: string) { const response = await request(base, path); expect(response.status).toBe(200); return response.json(); }
async function plan(base: string, type: string, target: string, key: string, cidr?: string) {
  const response = await request(base, "/changes", "POST", { type, target, key, reason: "演示审批流程", ...(cidr ? { cidr } : {}) });
  expect(response.status).toBe(201); return (await response.json()).change;
}
async function execute(base: string, id: string) {
  expect((await request(base, "/changes/" + id + "/approve", "POST", { confirmation: true })).status).toBe(200);
  expect((await request(base, "/changes/" + id + "/execute", "POST", { confirmation: true })).status).toBe(200);
}

it("serves eight interactive modules inside the unchanged menu structure", async () => {
  await fixture(async base => {
    for (const [key, config] of Object.entries(modules)) {
      const html = await fetch(base + config.path).then(r => r.text());
      expect(html).toContain('src="/modules/content/' + key + '"');
      for (const item of Object.values(modules)) expect(html).toContain('href="' + item.path + '"');
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect((await fetch(base + "/modules/content/" + key)).status).toBe(200);
      const value = await data(base, "/" + key); expect(value.mode).toBe("mock"); expect(value.items.length).toBeGreaterThan(0);
    }
  });
});

it("keeps cluster counts consistent, filters accounts and produces a shared-Agent RCA", async () => {
  await fixture(async base => {
    const value = await data(base, "/eks?account=wallpaper-prd"); expect(value.items).toHaveLength(1);
    const cluster = value.items[0]; expect(cluster.pods).toHaveLength(cluster.totalPods); expect(cluster.nodeItems).toHaveLength(cluster.nodes);
    expect(cluster.pods.filter((p: { status: string }) => p.status === "Running")).toHaveLength(cluster.readyPods);
    const response = await request(base, "/eks/" + cluster.id + "/analyze", "POST", { key: "analysis-once" });
    expect(response.status).toBe(201); const rca = await response.json(); expect(rca.run.result.rca_report.status).toBe("hypothesis");
    expect(rca.alertUrl).toContain("/alert-center?alert=");
    const report = await fetch(base + "/api/alert-center/" + rca.run.id, { headers: { "x-user-id": "alice" } }).then(r => r.json());
    expect(report.report.hypotheses[0].explanation).toContain("CPU");
    expect(report.cluster).toBe(cluster.name); expect(report.report.hypotheses[0].explanation).toContain(cluster.name);
    const repeated = await (await request(base, "/eks/" + cluster.id + "/analyze", "POST", { key: "analysis-once" })).json();
    expect(repeated.run.id).toBe(rca.run.id);
  });
});

it("reconciles cost totals, comparison, groups, commitments and unit denominators", async () => {
  await fixture(async base => {
    const overview = await data(base, "/cost-overview"); expect(overview.summary.total).toBeCloseTo(4213.9);
    expect(overview.items.reduce((sum: number, row: { amount: number }) => sum + row.amount, 0)).toBeCloseTo(overview.summary.total);
    const filtered = await data(base, "/cost-explorer?account=wallpaper-prd&service=EC2&period=previous&groupBy=account");
    expect(filtered.summary.total).toBe(1850); expect(filtered.items[0].name).toBe("wallpaper-prd");
    const unit = await data(base, "/unit-cost?account=wallpaper-prd"); expect(unit.items[0].perThousand).toBeCloseTo(0.357);
    const commitments = await data(base, "/commitments?account=wallpaper-prd");
    for (const row of commitments.items) expect(row.coveredAmount + row.uncoveredAmount).toBeCloseTo(row.amount);
    expect((await data(base, "/cost-explorer?search=not-found")).summary.total).toBe(0);
    expect((await data(base, "/unit-cost?search=not-found")).items).toHaveLength(0);
    expect((await request(base, "/cost-overview?account=other")).status).toBe(422);
  });
});

it("persists Health handling and isolates each user's events and audit history", async () => {
  await fixture(async (base, path) => {
    expect((await request(base, "/health/health-0/state", "POST", { state: "resolved", reason: "模拟核查完成" })).status).toBe(200);
    expect((await request(base, "/health/health-0/state", "POST", { state: "resolved", reason: "模拟核查完成" })).status).toBe(200);
    const stored = new ModuleStore(path).query("alice", "health", {});
    expect(stored.audits).toHaveLength(1);
    expect((stored.items[0] as { state: string }).state).toBe("resolved");
    const bob = await (await request(base, "/health", "GET", undefined, "bob")).json(); expect(bob.items[0].state).toBe("open"); expect(bob.audits).toHaveLength(0);
  });
});

it("runs certificate renewal validation and deployment only through approved versioned plans", async () => {
  await fixture(async (base, path) => {
    const renewal = await plan(base, "renew_certificate", "cert-0", "cert-renew");
    expect((await request(base, "/changes/" + renewal.id + "/execute", "POST", { confirmation: true })).status).toBe(409);
    expect((await request(base, "/changes/" + renewal.id + "/approve", "POST", { confirmation: false })).status).toBe(422);
    await execute(base, renewal.id);
    expect((await data(base, "/certificates")).items[0].state).toBe("pending_validation");
    await execute(base, (await plan(base, "validate_certificate", "cert-0", "cert-validate")).id);
    expect((await data(base, "/certificates")).items[0].state).toBe("ready_to_deploy");
    const deployment = await plan(base, "deploy_certificate", "cert-0", "cert-deploy"); await execute(base, deployment.id);
    await request(base, "/changes/" + deployment.id + "/execute", "POST", { confirmation: true });
    const cert = (await data(base, "/certificates")).items[0]; expect(cert.state).toBe("issued"); expect(cert.deployments).toBe(2); expect(cert.remainingDays).toBeGreaterThanOrEqual(364);
    const stored = new ModuleStore(path).query("alice", "certificates", {}); expect(stored.changes.filter(c => c.status === "executed")).toHaveLength(3);
  });
});

it("normalizes WAF CIDRs, deduplicates plans, prevents stale execution and supports approved removal", async () => {
  await fixture(async base => {
    expect(normalizeCidr("198.51.100.7/24")).toBe("198.51.100.0/24");
    const first = await plan(base, "block_ip", "acl-0", "block-1", "198.51.100.7/24");
    const same = await plan(base, "block_ip", "acl-0", "block-1", "198.51.100.0/24"); expect(same.id).toBe(first.id);
    const stale = await plan(base, "block_ip", "acl-0", "block-2", "192.0.2.1");
    await execute(base, first.id);
    await request(base, "/changes/" + stale.id + "/approve", "POST", { confirmation: true });
    expect((await request(base, "/changes/" + stale.id + "/execute", "POST", { confirmation: true })).status).toBe(409);
    const remove = await plan(base, "unblock_ip", "acl-0", "remove-1", "198.51.100.0/24"); await execute(base, remove.id);
    expect((await data(base, "/waf")).blocks.some((b: { cidr: string }) => b.cidr === "198.51.100.0/24")).toBe(false);
    expect((await request(base, "/changes", "POST", { type: "block_ip", target: "acl-0", key: "bad", reason: "测试", cidr: "not-ip" })).status).toBe(422);
  });
});

it("enforces domain permissions, human confirmation and owner isolation for changes", async () => {
  await fixture(async base => {
    expect((await request(base, "/waf", "GET", undefined, "alice", "FinOps")).status).toBe(403);
    expect((await request(base, "/changes", "POST", { type: "renew_certificate", target: "cert-0", key: "readonly", reason: "测试" }, "alice", "Resource")).status).toBe(403);
    const change = await plan(base, "block_ip", "acl-0", "owner", "192.0.2.5");
    expect((await request(base, "/changes/" + change.id + "/approve", "POST", { confirmation: true }, "bob")).status).toBe(404);
    expect((await request(base, "/changes/" + change.id + "/approve", "POST", { confirmation: true }, "alice", "Delivery")).status).toBe(403);
    await request(base, "/changes/" + change.id + "/reject", "POST", { confirmation: true });
    expect((await request(base, "/changes/" + change.id + "/execute", "POST", { confirmation: true })).status).toBe(409);
    vi.stubEnv("AIOPS_TRUST_KEYCLOAK_PROXY", "true");
    expect((await fetch(base + "/api/modules/eks")).status).toBe(401);
  });
});
