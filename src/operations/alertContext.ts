import type { Run } from "./service.js";

export const alertScenarios = {
  oom: { title: "Render Worker 内存异常", severity: "critical", account: "wallpaper-prd" },
  crashloop: { title: "Render Worker 启动反复失败", severity: "critical", account: "wallpaper-stg" },
  release_change: { title: "Render Worker 发布后出现崩溃", severity: "critical", account: "wallpaper-prd" },
  missing: { title: "Pod Pending，等待调度证据", severity: "warning", account: "wallpaper-stg" },
} as const;

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
}

export function alertDetail(run: Run) {
  const scenario = alertScenarios[run.scenario as keyof typeof alertScenarios];
  const timeline: { time: string; type: string; title: string; detail: string; evidenceIds: string[] }[] = [];
  const facts = run.result?.rca_report?.facts ?? [];
  for (const call of run.result?.tool_calls ?? []) {
    const data = call.result.data;
    if ((data.account_name ?? data.account_id) !== run.account) continue;
    const ids = facts.filter(fact => fact.tool === call.name).map(fact => fact.id);
    if (call.name === "query_release_changes") for (const change of rows(data.changes)) {
      timeline.push({ time: String(change.deployedAt), type: "release", title: "部署发布 · " + String(change.workload),
        detail: [change.cluster, change.namespace, String(change.fromImage) + " → " + String(change.toImage), JSON.stringify(change.configDiff ?? {})].join(" / "), evidenceIds: ids });
    }
    if (call.name === "query_cluster_status") for (const pod of rows(data.pods)) {
      timeline.push({ time: String(pod.firstFailureAt), type: "failure", title: "首次故障 · " + String(pod.name),
        detail: String(pod.state) + " / " + String(pod.lastTerminationReason) + " / 重启 " + String(pod.restartCount), evidenceIds: ids });
    }
    if (call.name === "query_logs") for (const log of rows(data.events)) {
      timeline.push({ time: String(log.timestamp), type: "log", title: "容器日志 · " + String(log.container), detail: String(log.message), evidenceIds: ids });
    }
  }
  if (run.finishedAt) timeline.push({ time: run.finishedAt, type: "report", title: "共享 Agent 完成 RCA", detail: "调查完成不代表故障已恢复；发布关联不等于因果确认", evidenceIds: [] });
  return {
    id: run.id, title: scenario?.title ?? "模拟告警", severity: scenario?.severity ?? "warning",
    account: run.account, scenario: run.scenario, state: run.alertState?.status ?? "firing", mode: "mock", startedAt: run.startedAt,
    incidentId: run.incidentId ?? run.id, handlingHistory: run.alertState?.history ?? [],
    cluster: run.clusterName ?? "render-cluster",
    rcaStatus: run.result?.rca_report?.status ?? (run.status === "running" ? "running" : "failed"), report: run.result?.rca_report,
    investigation: run.result?.investigation, events: run.events, error: run.error, followUps: run.followUps ?? [],
    notification: run.notification ?? { status: run.status === "completed" ? "pending" : "not_ready", reason: run.status === "completed" ? "等待自动模拟发送" : "RCA 尚未完成或失败，不自动发送" },
    timeline: timeline.filter(event => Number.isFinite(Date.parse(event.time))).sort((a, b) => Date.parse(a.time) - Date.parse(b.time)),
    chatUrl: "/agent-chat/demo/?alert=" + encodeURIComponent(run.id),
  };
}
