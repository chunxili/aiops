import type { ChatRequest } from "../../schemas/agent.js";
import type { UserIdentity } from "../../auth/identity.js";
import { AwsScopeError } from "../../integrations/aws/scopedProvider.js";
import type { AwsProvider, AwsIdentity } from "../../integrations/aws/provider.js";
import { toolDefinitions } from "../../tools/definitions.js";
import { ToolRegistry, ToolPermissionError } from "../../tools/registry.js";

export const pilotTargets = [
  { account: "Wallpaper STG", cluster: "platform-staging", group: "pilot-wallpaper-stg", accountId: "222222222222" },
  { account: "IAFD PRD", cluster: "platform-prod", group: "pilot-iafd-prd", accountId: "000000000000" },
];
export function pilotAccounts(identity: UserIdentity) {
  return pilotTargets.filter(t => process.env.AIOPS_TRUST_KEYCLOAK_PROXY !== "true" || identity.groups.includes(t.group));
}
export function pilotTarget(request: ChatRequest, identity: UserIdentity): NonNullable<ChatRequest["target"]> | undefined {
  if (!identity.modulePermissions.includes("EKS")) throw new ToolPermissionError("集群诊断需要 EKS 模块权限");
  const candidates = pilotTargets.filter(t => request.message.toLowerCase().includes(t.account.toLowerCase()) || (t.account === "Wallpaper STG" ? /\bstg\b|测试/i.test(request.message) : /\bprd\b|生产/i.test(request.message)));
  if (!request.target && candidates.length > 1) return undefined;
  const target = request.target ?? candidates[0];
  if (!target) return undefined;
  const exact = pilotTargets.find(t => t.account === target.account && t.cluster === target.cluster);
  if (!exact) throw new AwsScopeError("DSH 试点只允许已登记的演示账号与集群", 403);
  if (!pilotAccounts(identity).includes(exact)) throw new AwsScopeError("当前身份无权访问该演示账号", 403);
  return { account: exact.account, cluster: exact.cluster };
}

// The pilot reuses names, manifests, registry guards and dispatch. Only the two
// data handlers receive scoped fake fixtures; existing routes/definitions stay intact.
export function pilotRegistry(target: NonNullable<ChatRequest["target"]>, identity: UserIdentity): ToolRegistry {
  const account = pilotTargets.find(t => t.account === target.account && t.cluster === target.cluster)!;
  const now = new Date().toISOString();
  const info: AwsIdentity = { accountId: account.accountId, accountName: target.account, roleArn: `arn:aws:iam::${account.accountId}:role/pilot-readonly`, region: "us-east-1" };
  const provider: AwsProvider = { identity: async () => info, accounts: async () => [info] };
  const scope = { account_id: info.accountId, account_name: info.accountName, cluster: target.cluster, namespace: "platform", workload: "render-api", collected_at: now, source: "mock" };
  return new ToolRegistry(provider, identity.modulePermissions, toolDefinitions.filter(d => ["query_cluster_status", "query_logs"].includes(d.manifest.name)).map(d => ({ ...d,
    handler: async () => d.manifest.name === "query_cluster_status" ? {
      tool: d.manifest.name, category: "EKS" as const, readonly: true as const,
      summary: `${target.account} / ${target.cluster}: render-api OOMKilled，重启 6 次`,
      data: { ...scope, pods: [{ name: "render-api-7db8f-demo", status: "CrashLoopBackOff", restarts: 6, lastTerminationReason: "OOMKilled", memoryLimitMiB: 256 }], events: [{ reason: "BackOff", message: "Back-off restarting failed container" }] },
    } : {
      tool: d.manifest.name, category: "Log" as const, readonly: true as const,
      summary: `${target.account} / ${target.cluster}: render-api 内存分配错误（假数据）`,
      data: { ...scope, log_group: `/aws/eks/${target.cluster}/render-api`, events: [{ timestamp: now, level: "ERROR", message: "render-api allocation failed before container restart" }], missing: ["historical-memory-metrics", "release-history"] },
    },
  })));
}
