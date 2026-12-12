import type { ToolCall } from "../schemas/agent.js";
import type { RcaEvidence, RcaReport } from "./evidenceRca.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}
function rows(value: unknown) {
  return Array.isArray(value) ? value.map(record) : [];
}
function sameWorkload(left: Record<string, unknown>, right: Record<string, unknown>) {
  return ["cluster", "namespace", "workload"].every(key =>
    typeof left[key] === "string" && left[key] !== "" && left[key] === right[key]);
}

export function workloadRca(calls: ToolCall[], now: Date): RcaReport {
  const facts: RcaEvidence[] = [];
  const hypotheses: RcaReport["hypotheses"] = [];
  const missing = new Set<string>();
  const next = new Set<string>();
  const fresh = calls.filter(call => {
    const time = Date.parse(String(call.result.data.collectedAt));
    return Number.isFinite(time) && now.getTime() - time <= 300_000 && time <= now.getTime() + 60_000;
  });
  function add(call: ToolCall, observation: string) {
    const id = "W" + (facts.length + 1);
    facts.push({
      id, tool: call.name, scope: String(call.result.data.account_name ?? call.result.data.account_id ?? "未提供账号"),
      collectedAt: String(call.result.data.collectedAt), observation,
    });
    return id;
  }
  for (const call of fresh.filter(call => call.name === "query_cluster_status")) {
    const account = call.result.data.account_name ?? call.result.data.account_id;
    for (const pod of rows(call.result.data.pods)) {
      const oom = pod.lastTerminationReason === "OOMKilled";
      const crash = pod.state === "CrashLoopBackOff";
      const abnormal = oom || crash || pod.exitCode === 137 ||
        (typeof pod.restartCount === "number" && pod.restartCount > 0);
      if (!abnormal) continue;
      const identity = String(pod.workload ?? pod.name ?? "未知工作负载");
      const podId = add(call, identity + " · 状态 " + String(pod.state) + " · 上次退出 " +
        String(pod.lastTerminationReason) + " · 重启 " + String(pod.restartCount));
      const failureTime = Date.parse(String(pod.firstFailureAt));
      const scopeValid = typeof account === "string" && account.length > 0 &&
        ["cluster", "namespace", "workload"].every(key => typeof pod[key] === "string" && pod[key] !== "");
      if (!scopeValid || !Number.isFinite(failureTime) || failureTime > now.getTime()) {
        missing.add(identity + " 缺少有效账号、资源范围或故障发生时间，无法关联");
        continue;
      }
      if (oom) {
        hypotheses.push({
          explanation: identity + " 上次容器退出明确为 OOMKilled，可能存在内存压力",
          evidenceIds: [podId],
          limitations: ["OOMKilled 不能单独证明内存泄漏或 memory limit 过低，需要指标验证"],
        });
        next.add("检查容器内存峰值、memory limit、节点内存压力及 OOM 事件");
      } else if (pod.exitCode === 137) {
        missing.add(identity + " 退出码 137 不能单独证明 OOM，需补查终止原因");
      }
      if (crash) {
        missing.add(identity + " CrashLoopBackOff 是重复崩溃现象，需结合退出原因和上一实例日志");
        next.add("读取同 Pod、同容器上一实例日志，核对退出码与启动配置");
        const logs = fresh.filter(entry => entry.name === "query_logs" &&
          (entry.result.data.account_name ?? entry.result.data.account_id) === account);
        for (const logCall of logs) {
          const errors = rows(logCall.result.data.events).filter(event => {
            const time = Date.parse(String(event.timestamp));
            return sameWorkload(pod, event) && event.pod === pod.name && event.container === pod.container &&
              typeof pod.name === "string" && typeof pod.container === "string" && event.level === "ERROR" &&
              time >= failureTime && time <= failureTime + 600_000 && time <= now.getTime();
          });
          if (errors.length) {
            const logId = add(logCall, identity + " 同容器错误日志：" + String(errors[0].message).slice(0, 500));
            hypotheses.push({
              explanation: identity + " 重复崩溃伴随同容器启动错误，启动失败可能与错误日志有关",
              evidenceIds: [podId, logId], limitations: ["日志与崩溃在时间和资源上关联，仍需核对具体代码及配置"],
            });
          }
        }
      }
      const releaseCalls = fresh.filter(entry => entry.name === "query_release_changes" &&
        (entry.result.data.account_name ?? entry.result.data.account_id) === account);
      let correlated = false;
      for (const releaseCall of releaseCalls) {
        for (const change of rows(releaseCall.result.data.changes)) {
          const releasedAt = Date.parse(String(change.deployedAt));
          if (!sameWorkload(pod, change) || typeof pod.image !== "string" || pod.image !== change.toImage ||
            !Number.isFinite(releasedAt) || releasedAt > failureTime || failureTime - releasedAt > 1_800_000) continue;
          correlated = true;
          const releaseId = add(releaseCall, identity + " 在故障前 " +
            Math.round((failureTime - releasedAt) / 60_000) + " 分钟发布：" +
            String(change.fromImage) + " → " + String(change.toImage) +
            "；变更 " + JSON.stringify(change.configDiff ?? {}).slice(0, 500));
          hypotheses.push({
            explanation: identity + " 故障与最近发布在账号、工作负载、镜像和时间上关联",
            evidenceIds: [podId, releaseId],
            limitations: ["时间相关不能证明发布导致故障，需要对照旧版本指标、配置差异和错误日志"],
          });
          next.add("对比发布前后的错误率、重启率、镜像和配置差异，再评估需审批的回滚方案");
        }
      }
      if (!correlated) missing.add(identity + " 未找到同账号、同工作负载、匹配镜像且故障前 30 分钟内的发布证据");
    }
  }
  return {
    status: hypotheses.length ? "hypothesis" : "insufficient_evidence",
    facts, hypotheses, missingEvidence: [...missing], nextSteps: [...next],
  };
}
