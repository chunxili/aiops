import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { AgentOrchestrator } from "../agent/orchestrator.js";
import { MockModelClient } from "../agent/modelAdapter.js";
import { MockAwsProvider } from "../integrations/aws/provider.js";
import { ToolRegistry } from "../tools/registry.js";
import type { ToolDefinition } from "../tools/definitions.js";
import type { UserIdentity } from "../auth/identity.js";
import type { ChatResponse, ToolResult } from "../schemas/agent.js";

export type Scenario = "capacity" | "healthy" | "missing" | "tool_failure" | "oom" | "crashloop" | "release_change";
export type RunEvent = { time: string; step: string; status: string; durationMs?: number; detail: string };
export type Run = {
  clusterName?: string;
  incidentId?: string; executionKey?: string;
  alertState?: { status: "firing" | "acknowledged" | "resolved"; history: { status: string; actor: string; reason: string; time: string }[] };
  id: string; owner: string; source: "chat" | "alert"; scenario: Scenario; account: string;
  status: "running" | "completed" | "failed" | "interrupted"; startedAt: string; finishedAt?: string;
  durationMs?: number; events: RunEvent[]; result?: ChatResponse; error?: string;
  feedback?: "helpful" | "unhelpful"; tokens: null; cost: null; mode: "mock";
  followUps?: { id: string; question: string; answer: string; time: string }[];
  notification?: { status: "simulated" | "skipped" | "failed" | "manual_required"; recordId?: string; reason: string; updatedAt: string };
};
export class InvestigationConflict extends Error {}

class TracedRegistry extends ToolRegistry {
  constructor(definitions: ToolDefinition[], permissions: string[], private readonly record: (event: RunEvent) => void) {
    super(new MockAwsProvider(), permissions, definitions);
  }
  async run(name: string): Promise<ToolResult> {
    const start = performance.now();
    this.record({ time: new Date().toISOString(), step: name, status: "running", detail: "开始只读取证" });
    try {
      const result = await super.run(name);
      this.record({ time: new Date().toISOString(), step: name, status: "completed", durationMs: performance.now() - start, detail: result.summary });
      return result;
    } catch (error) {
      this.record({ time: new Date().toISOString(), step: name, status: "failed", durationMs: performance.now() - start, detail: "工具执行失败" });
      throw error;
    }
  }
}

export function scenarioTools(scenario: Scenario, account: string, clusterName = "render-cluster"): ToolDefinition[] {
  const collectedAt = new Date().toISOString();
  const workload = ["oom", "crashloop", "release_change"].includes(scenario);
  const pending = scenario === "healthy" || workload ? 0 : 1;
  const scope = { cluster: clusterName, namespace: "render", workload: "render-worker" };
  const timestamp = (minutes: number) => new Date(Date.parse(collectedAt) - minutes * 60_000).toISOString();
  const pods = workload ? [{ ...scope, name: "render-worker-7bd-abc", container: "worker", image: "render-worker:v2",
    state: "CrashLoopBackOff", lastTerminationReason: scenario === "oom" ? "OOMKilled" : "Error",
    exitCode: scenario === "oom" ? 137 : 1, restartCount: 5, firstFailureAt: timestamp(5) }] : [];
  const definitions: { name: string; category: "EKS" | "Log" | "Alert"; data: Record<string, unknown> }[] = [
    { name: "query_alerts", category: "Alert", data: { alerts: scenario === "healthy" ? [] : [{ name: workload ? scenario : "PendingPod", severity: "warning" }] } },
    { name: "query_cluster_status", category: "EKS", data: {
      clusters: [{ name: clusterName, pods_pending: pending }],
      pods,
      events: scenario === "missing" || workload ? [] : [{ cluster: clusterName, reason: "FailedScheduling", message: "Insufficient cpu" }],
    } },
    { name: "query_logs", category: "Log", data: { events: workload && scenario !== "oom" ? [{ ...scope,
      pod: pods[0].name, container: "worker", timestamp: timestamp(4), level: "ERROR",
      message: "Startup failed: required RENDER_ENDPOINT configuration is missing" }] : [] } },
    ...(workload ? [{ name: "query_release_changes", category: "EKS" as const, data: { changes: scenario === "release_change" ? [{
      ...scope, fromImage: "render-worker:v1", toImage: "render-worker:v2", deployedAt: timestamp(8),
      configDiff: { RENDER_ENDPOINT: { before: "http://render.internal", after: null } },
    }] : [] } }] : []),
  ];
  return definitions.map(item => ({
    manifest: { name: item.name, category: item.category, description: "模拟运行证据查询", readOnly: true, examples: [], phases: ["detect"] },
    keywords: ["集群", "故障", "查询", "异常", "RCA"],
    handler: async () => {
      if (scenario === "tool_failure" && item.name === "query_logs") throw new Error("Simulated logs timeout");
      return { tool: item.name, category: item.category, readonly: true, summary: "模拟证据已采集",
        data: { ...item.data, account_name: account, collectedAt } };
    },
  }));
}

export class OperationsService {
  private alertCompleted?: (run: Run) => NonNullable<Run["notification"]>;
  private readonly path: string;
  private readonly runs: Run[];
  constructor(path = process.env.OPERATIONS_DATA_FILE ?? ".operations-runs.json") {
    this.path = resolve(path);
    this.runs = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : [];
    for (const run of this.runs) {
      if (run.status === "running") {
        run.status = "interrupted"; run.finishedAt = new Date().toISOString(); run.error = "服务重启，任务中断";
      }
    }
    this.save();
  }
  private save() {
    writeFileSync(this.path + ".tmp", JSON.stringify(this.runs), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
  }
  get storagePath() { return this.path; }
  onAlertCompleted(handler: (run: Run) => NonNullable<Run["notification"]>) {
    this.alertCompleted = handler;
    // Recover reports saved before notification processing or a process restart.
    for (const run of this.runs) this.notifyCompleted(run);
  }
  private notifyCompleted(run: Run) {
    if (!this.alertCompleted || run.source !== "alert" || run.alertState?.status === "resolved" || run.status !== "completed" || !run.result?.rca_report ||
      (run.notification && run.notification.status !== "failed")) return;
    try { run.notification = this.alertCompleted(run); }
    catch { run.notification = { status: "failed", reason: "模拟通知记录保存失败，可重试；RCA 报告已保留", updatedAt: new Date().toISOString() }; }
    this.save();
  }
  list(owner: string) { return this.runs.filter(run => run.owner === owner); }
  get(owner: string, id: string) { return this.list(owner).find(run => run.id === id); }
  latestAlerts(owner: string) {
    const incidents = new Map<string, Run>();
    for (const run of this.list(owner).filter(item => item.source === "alert")) {
      const key = run.incidentId ?? run.id; if (!incidents.has(key)) incidents.set(key, run);
    }
    return [...incidents.values()];
  }
  investigations(owner: string, id: string) {
    const run = this.get(owner, id); if (!run || run.source !== "alert") return [];
    return this.list(owner).filter(item => item.source === "alert" && (item.incidentId ?? item.id) === (run.incidentId ?? run.id));
  }
  setAlertState(owner: string, id: string, status: "firing" | "acknowledged" | "resolved", reason: string, actor: string) {
    const runs = this.investigations(owner, id); if (!runs.length) return undefined;
    if ((runs[0].alertState?.status ?? "firing") === status) return runs[0];
    const state = { status, history: [...(runs[0].alertState?.history ?? []), { status, actor, reason, time: new Date().toISOString() }] };
    const previous = runs.map(run => run.alertState);
    for (const run of runs) run.alertState = state;
    try { this.save(); } catch (error) { runs.forEach((run, index) => { run.alertState = previous[index]; }); throw error; }
    return runs[0];
  }
  updateNotification(owner: string, id: string, notification: NonNullable<Run["notification"]>) {
    const run = this.get(owner, id); if (!run) return;
    if (JSON.stringify(run.notification) === JSON.stringify(notification)) return;
    const previous = run.notification; run.notification = notification;
    try { this.save(); } catch (error) { run.notification = previous; throw error; }
  }
  async followUp(user: UserIdentity, id: string, question: string) {
    const run = this.get(user.userId, id);
    if (!run?.result || run.source !== "alert") return undefined;
    const snapshot = run.result.tool_calls;
    const definitions: ToolDefinition[] = snapshot.map(call => ({
      manifest: { name: call.name, category: call.result.category, description: "告警只读证据快照", readOnly: true, examples: [], phases: ["detect"] },
      keywords: ["集群", "RCA"], handler: async () => structuredClone(call.result),
    }));
    const registry = new ToolRegistry(new MockAwsProvider(), user.modulePermissions, definitions);
    const history = (run.followUps ?? []).slice(-8).map(turn => "用户：" + turn.question + "\n助手：" + turn.answer).join("\n");
    const result = await new AgentOrchestrator(new MockModelClient(), registry, { evidenceAsOf: new Date(run.startedAt) }).chat({
      request_type: "rca", message: "集群 RCA 告警追问；账号 " + run.account + "\n历史：" + history + "\n当前问题：" + question,
    }, user);
    const turn = { id: randomUUID(), question, time: new Date().toISOString(),
      answer: "基于该告警的模拟证据快照继续调查，调查时点：" + run.startedAt + "。历史采样不代表当前实时状态；本入口不会执行变更，写操作需另行审批。\n\n" + result.answer };
    (run.followUps ??= []).push(turn); this.save();
    return { ...turn, rca_report: result.rca_report, tool_calls: result.tool_calls };
  }
  feedback(owner: string, id: string, value: "helpful" | "unhelpful") {
    const run = this.get(owner, id);
    if (!run) return undefined;
    run.feedback = value; this.save(); return run;
  }
  async execute(user: UserIdentity, scenario: Scenario, source: "chat" | "alert", account: string, message: string, options?: { incidentId?: string; executionKey?: string; clusterName?: string }) {
    if (options?.executionKey) {
      const existing = this.list(user.userId).find(run => run.executionKey === options.executionKey);
      if (existing) {
        if (existing.incidentId !== options.incidentId || existing.account !== account || existing.clusterName !== options.clusterName) throw new InvestigationConflict("请求标识已用于另一个告警或集群");
        return existing;
      }
    }
    const start = performance.now();
    const run: Run = {
      id: randomUUID(), owner: user.userId, source, scenario, account, status: "running",
      startedAt: new Date().toISOString(), events: [], tokens: null, cost: null, mode: "mock",
      incidentId: options?.incidentId, executionKey: options?.executionKey,
      clusterName: options?.clusterName,
      alertState: options?.incidentId ? this.get(user.userId, options.incidentId)?.alertState : undefined,
    };
    this.runs.unshift(run); this.save();
    const record = (event: RunEvent) => { run.events.push(event); this.save(); };
    const registry = new TracedRegistry(scenarioTools(scenario, account, options?.clusterName), user.modulePermissions, record);
    try {
      record({ time: new Date().toISOString(), step: "shared-agent", status: "running", detail: "聊天与告警共用 LangGraph Agent" });
      const orchestrator = new AgentOrchestrator(new MockModelClient(), registry);
      run.result = await orchestrator.chat({ message: "集群 RCA 查询：" + message, request_type: "rca" }, user);
      run.status = "completed";
      record({ time: new Date().toISOString(), step: "report", status: "completed", detail: run.result.rca_report?.status ?? "unknown" });
    } catch {
      run.status = "failed"; run.error = "取证失败，请查看任务轨迹并重新运行";
    } finally {
      run.finishedAt = new Date().toISOString(); run.durationMs = performance.now() - start;
      this.save();
    }
    this.notifyCompleted(run);
    return run;
  }
  metrics(owner: string) {
    const runs = this.list(owner);
    const completed = runs.filter(run => run.status === "completed");
    const terminal = runs.filter(run => run.status !== "running");
    const durations = terminal.map(run => run.durationMs).filter((value): value is number => typeof value === "number").sort((a, b) => a - b);
    return {
      total: runs.length, completed: completed.length, failed: runs.filter(run => run.status === "failed").length,
      successRate: terminal.length ? completed.length / terminal.length : null,
      averageMs: durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
      p95Ms: durations.length ? durations[Math.ceil(durations.length * 0.95) - 1] : null,
      toolFailures: runs.flatMap(run => run.events).filter(event => event.status === "failed").length,
      insufficientEvidence: completed.filter(run => run.result?.rca_report?.status === "insufficient_evidence").length,
      helpful: runs.filter(run => run.feedback === "helpful").length,
      tokens: null, cost: null, mode: "mock",
    };
  }
}
