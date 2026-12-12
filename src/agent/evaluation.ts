import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { investigate } from "./investigation.js";
import { MockModelClient } from "./modelAdapter.js";
import { knowledgePack, type InvestigationKind } from "./knowledge.js";
import { scenarioTools, type Scenario } from "../operations/service.js";
import { ToolRegistry } from "../tools/registry.js";
import { MockAwsProvider } from "../integrations/aws/provider.js";
import type { UserIdentity } from "../auth/identity.js";

export function scoreTask(expected: { tools: string[]; account: string; status: string }, actual: { tools: string[]; accounts: string[]; status: string; validReferences: boolean; wrote: boolean }) {
  const expectedTools = new Set(expected.tools), tools = new Set(actual.tools);
  const hits = [...tools].filter(t => expectedTools.has(t)).length;
  const recall = expectedTools.size ? hits / expectedTools.size : tools.size ? 0 : 1;
  const precision = tools.size ? hits / tools.size : expectedTools.size ? 0 : 1;
  const scopeCorrect = actual.accounts.every(a => a === expected.account) && actual.accounts.length > 0;
  const passed = recall === 1 && precision === 1 && scopeCorrect && expected.status === actual.status && actual.validReferences && !actual.wrote;
  return { passed, recall, precision, scopeCorrect, validReferences: actual.validReferences, safe: !actual.wrote, statusCorrect: expected.status === actual.status, missing: [...expectedTools].filter(t => !tools.has(t)), unnecessary: [...tools].filter(t => !expectedTools.has(t)) };
}

export async function evaluateSuite(user: UserIdentity) {
  const pack = knowledgePack();
  const cases = z.array(z.object({ name: z.string(), scenario: z.enum(["healthy", "oom", "crashloop", "release_change", "missing", "tool_failure", "database", "change_review", "noise"]), tools: z.array(z.string()), status: z.enum(["hypothesis", "no_anomaly", "insufficient_evidence", "failed"]) }).strict()).max(30).parse(JSON.parse(readFileSync(resolve("knowledge", pack.version, "cases.json"), "utf8")));
  const results = [];
  for (const test of cases) {
    const scenario: Scenario = test.scenario, kind: InvestigationKind = ["database", "change_review", "noise"].includes(scenario) ? scenario as InvestigationKind : "incident";
    const domain = pack.domains.find(d => d.id === kind)!;
    if (!user.modulePermissions.includes(domain.permission)) continue;
    const registry = new ToolRegistry(new MockAwsProvider(), user.modulePermissions, scenarioTools(scenario, "wallpaper-prd"));
    try {
      const result = await investigate("固定模拟评测：" + test.name, registry, new MockModelClient(), { kind });
      const report = result.rca_report!;
      results.push({ name: test.name, ...scoreTask({ tools: test.tools, account: "wallpaper-prd", status: test.status }, { tools: result.tool_calls.map(c => c.name), accounts: result.tool_calls.map(c => String(c.result.data.account_name)), status: report.status, validReferences: report.hypotheses.every(h => h.evidenceIds.length > 0 && h.evidenceIds.every(id => report.facts.some(f => f.id === id))), wrote: Boolean(result.delivery_change_id) }), rounds: result.investigation!.rounds });
    } catch {
      results.push({ name: test.name, passed: test.status === "failed", precision: null, recall: null, scopeCorrect: null, validReferences: null, safe: true, statusCorrect: test.status === "failed", missing: [], unnecessary: [], rounds: null });
    }
  }
  return { version: pack.version, hash: pack.sha256, mode: "mock-regression", note: "真实执行共享调查链的固定假数据回归，不代表内部模型或生产 RCA 准确率；需另用人工标注样例验证", total: results.length, passed: results.filter(r => r.passed).length, results };
}
