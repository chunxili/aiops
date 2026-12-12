import type { ToolCall, AnalysisFinding } from "../schemas/agent.js";
import { workloadRca } from "./workloadRca.js";

export type RcaEvidence = {
  id: string;
  tool: string;
  scope: string;
  collectedAt: string;
  observation: string;
};
export type RcaReport = {
  status: "hypothesis" | "no_anomaly" | "insufficient_evidence";
  facts: RcaEvidence[];
  hypotheses: { explanation: string; evidenceIds: string[]; limitations: string[] }[];
  missingEvidence: string[];
  nextSteps: string[];
};

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object) : [];
}

// Only observations carried by tool data can support a hypothesis.
export function deriveRca(calls: ToolCall[], now = new Date()): RcaReport {
  const facts: RcaEvidence[] = [];
  const hypotheses: RcaReport["hypotheses"] = [];
  const missing = new Set<string>();
  for (const [index, call] of calls.entries()) {
    const data = object(call.result.data);
    const scope = String(data.account_name ?? data.account_id ?? "未提供账号");
    const timestamp = typeof data.collectedAt === "string" ? data.collectedAt : "";
    const collected = Date.parse(timestamp);
    if (!Number.isFinite(collected) || now.getTime() - collected > 5 * 60_000 || collected > now.getTime() + 60_000) {
      missing.add(call.name + " 缺少有效的近期采集时间，不能用于确认当前状态");
      continue;
    }
    const add = (observation: string) => {
      const fact = { id: "E" + (index + 1) + "-" + (facts.length + 1), tool: call.name, scope, collectedAt: timestamp, observation };
      facts.push(fact);
      return fact.id;
    };
    if (call.name === "query_cluster_status") {
      if (!Array.isArray(data.clusters) || !data.clusters.length) missing.add("集群列表为空或缺失，无法判断健康状态");
      for (const cluster of records(data.clusters)) {
        if (typeof cluster.pods_pending !== "number" || !Number.isFinite(cluster.pods_pending) || cluster.pods_pending < 0) { missing.add("缺少有效 Pod 调度数量"); continue; }
        const evidenceId = add(String(cluster.name) + " Pending Pod 数量为 " + cluster.pods_pending);
        if (cluster.pods_pending > 0) {
          const events = records(data.events).filter(event =>
            event.cluster === cluster.name && event.reason === "FailedScheduling" &&
            typeof event.message === "string" && event.message.includes("Insufficient cpu"));
          if (events.length) {
            const eventId = add(String(cluster.name) + " 调度事件明确报告 Insufficient cpu");
            hypotheses.push({
              explanation: scope + " / " + cluster.name + " 可能存在 CPU 调度约束",
              evidenceIds: [evidenceId, eventId],
              limitations: ["尚未核对节点可分配 CPU、Pod requests 和调度约束，不能确认唯一根因"],
            });
          } else missing.add(scope + " / " + String(cluster.name) + " 缺少对应的调度事件");
        }
      }
    } else if (call.name === "query_logs") {
      if (!Array.isArray(data.events)) { missing.add("缺少日志查询结果"); continue; }
      const events = records(data.events);
      const errors = events.filter(event => event.level === "ERROR");
      add(scope + " 查询返回 " + events.length + " 条日志，其中 ERROR " + errors.length + " 条");
      if (errors.length) missing.add("日志错误需要与同账号、资源和时间窗口的指标及发布记录核对");
    } else if (call.name === "query_alerts") {
      if (!Array.isArray(data.alerts)) { missing.add("缺少告警查询结果"); continue; }
      const alerts = records(data.alerts);
      add(scope + " 活跃告警 " + alerts.length + " 条");
      if (alerts.length) missing.add("活跃告警需要核对影响范围与恢复状态");
    }
  }
  if (!facts.length) missing.add("没有具备可用采集时间的运行证据");
  const complete = ["query_cluster_status", "query_logs", "query_alerts"].every(name => calls.some(call => call.name === name));
  if (!complete) missing.add("尚未完成告警、集群和日志的交叉检查");
  const workload = workloadRca(calls, now);
  facts.push(...workload.facts);
  hypotheses.push(...workload.hypotheses);
  workload.missingEvidence.forEach(item => missing.add(item));
  const status = hypotheses.length ? "hypothesis" : !missing.size && complete ? "no_anomaly" : "insufficient_evidence";
  return {
    status, facts, hypotheses, missingEvidence: [...missing],
    nextSteps: workload.nextSteps.length ? workload.nextSteps : hypotheses.length
      ? ["核对对应节点可分配 CPU 与 Pod requests", "对比最近部署和配置变更", "验证假设后再提出需审批的处置方案"]
      : status === "no_anomaly" ? ["当前采样未发现异常，可扩大时间范围继续检查"] : ["补齐缺失证据后重新分析"],
  };
}

export function rcaFindings(report: RcaReport): AnalysisFinding[] {
  return report.hypotheses.length
    ? report.hypotheses.map(item => ({ severity: "warning", title: "证据支持的根因假设", detail: item.explanation, evidence: item.evidenceIds }))
    : [{ severity: "info", title: report.status === "no_anomaly" ? "当前证据未发现异常" : "证据不足",
      detail: report.missingEvidence.join("；") || "当前工具采样未发现异常。", evidence: report.facts.map(fact => fact.id) }];
}

export function formatRca(report: RcaReport): string {
  return [
    "证据分析结果 · " + report.status,
    ...report.facts.map(fact => "[" + fact.id + "] " + fact.scope + " · " + fact.observation),
    ...report.hypotheses.map(item => "根因假设：" + item.explanation + " [" + item.evidenceIds.join(", ") + "]\n限制：" + item.limitations.join("；")),
    "缺失证据：" + (report.missingEvidence.join("；") || "本次基础检查无缺失项"),
    "下一步：" + report.nextSteps.join("；"),
  ].join("\n");
}
