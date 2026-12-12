import { createHash } from "node:crypto";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { z } from "zod";
import type { UserIdentity } from "../auth/identity.js";
import { getModelClient, MockModelClient, type ModelClient } from "../agent/modelAdapter.js";
import { getAwsProvider } from "../integrations/aws/provider.js";
import { ToolRegistry } from "../tools/registry.js";
import type { ToolDefinition } from "../tools/definitions.js";
import type { ToolCall } from "../schemas/agent.js";
import { accounts, modules, type ModuleName } from "./catalog.js";
import { ModuleError, ModuleStore, type ChangeInput } from "./store.js";

export const platformChatSchema = z.object({ channel: z.literal("platform"), message: z.string().trim().min(1).max(4000), conversation_id: z.string().min(1).max(100), request_id: z.string().min(1).max(100), accounts: z.array(z.enum(accounts)).max(2).optional() }).strict();
type Input = z.infer<typeof platformChatSchema>;
type Session = { scope: string[]; message: string; pending?: string; replay: Map<string, { input: string; result: unknown }> };
const domains: { module: ModuleName; name: string; category: "EKS" | "FinOps" | "Resource"; words: RegExp }[] = [
  { module: "eks", name: "query_cluster_status", category: "EKS", words: /集群|节点|pod|eks|render|资源|日志|pending/i },
  { module: "health", name: "query_aws_health", category: "Resource", words: /health|健康事件|维护事件|云事件/i },
  { module: "cost-explorer", name: "query_service_cost", category: "FinOps", words: /费用|成本|账单|cost|finops|spend|ri\/sp|单位成本/i },
  { module: "certificates", name: "query_certificates", category: "Resource", words: /证书|ssl|certificate|域名/i },
  { module: "waf", name: "query_waf", category: "Resource", words: /waf|黑名单|封禁|解封|ipset|防火墙/i },
];
export class PlatformChat {
  private sessions = new Map<string, Session>();
  private active = new Set<string>();
  constructor(private store: ModuleStore, private model: () => ModelClient = getModelClient) {}
  async chat(input: Input, identity: UserIdentity) {
    const key = identity.userId + ":" + input.conversation_id;
    if (this.active.has(key)) throw new ModuleError("当前会话正在处理，请稍后重试", 409);
    const session: Session = this.sessions.get(key) ?? { scope: [], message: "", replay: new Map() };
    const encoded = JSON.stringify(input), previous = session.replay.get(input.request_id);
    if (previous) {
      if (previous.input !== encoded) throw new ModuleError("请求编号已用于其他问题", 409);
      const cached = previous.result as { tool_calls: ToolCall[]; change?: unknown };
      if (cached.tool_calls.some(call => !identity.modulePermissions.includes(call.result.category)) || (cached.change && !identity.modulePermissions.includes("Delivery"))) throw new ModuleError("当前权限不允许读取该请求结果", 403);
      return structuredClone(previous.result);
    }
    this.active.add(key);
    try {
      const message = session.pending ? session.pending + "；" + input.message : input.message;
      const scopeText = /\bprd\b|\bstg\b|生产|测试|多账号|两个账号|所有账号|全部账号|跨账号/i.test(input.message) ? input.message : message;
      let scope: string[] = accounts.filter(account => scopeText.toLowerCase().includes(account) || (account.endsWith("prd") ? /\bprd\b|生产/i : /\bstg\b|测试/i).test(scopeText));
      if (/多账号|两个账号|所有账号|全部账号|跨账号/.test(scopeText)) scope = [...accounts];
      if (!scope.length) scope = input.accounts?.length ? input.accounts : session.scope;
      const clarify = (answer: string) => ({ mode: "mock", conversation_id: input.conversation_id, answer, needs_clarification: true, tool_calls: [], accounts: scope });
      let result: unknown;
      if (!scope.length) { session.pending = message; result = clarify("请指定 wallpaper-prd（生产）、wallpaper-stg（测试），或两个账号一起查询。"); }
      else {
        const client = this.model();
        const demo = client instanceof MockModelClient;
        let selected = domains.filter(domain => domain.words.test(message));
        if (!selected.length && /继续|这些|它们|对比|上月|本月/.test(message)) selected = domains.filter(domain => domain.words.test(session.message));
        if (/全部模块|所有模块|全面检查/.test(message)) selected = [...domains];
        const write = /续期|更新证书|验证证书|部署证书|封禁|解封|加入黑名单|添加黑名单|移除黑名单/.test(message);
        if (!demo && !write) selected = domains.filter(domain => identity.modulePermissions.includes(modules[domain.module].permission));
        if (/删除|扩容|重启|回滚|缩容|修改|delete|restart|scale/i.test(message)) result = { ...clarify("当前演示仅支持证书续期、验证、部署和 WAF 封禁/解封的待审批计划。这项变更尚无执行器，不会执行；请换用受支持的变更类型。"), needs_clarification: false };
        else if (!selected.length) { session.pending = message; result = clarify("你想查询集群、AWS Health、费用、证书还是 WAF？变更请说明账号、目标及操作。"); }
        else {
          for (const domain of selected) if (!identity.modulePermissions.includes(modules[domain.module].permission)) throw new ModuleError("没有" + modules[domain.module].title + "模块权限", 403);
          const definitions: ToolDefinition[] = selected.map(domain => ({
            manifest: { name: domain.name, category: domain.category, description: modules[domain.module].title + "：" + domain.words.source, readOnly: true, examples: [], phases: ["query"] }, keywords: [""],
            handler: async () => {
              const module = domain.module === "cost-explorer" && /单位成本/.test(message) ? "unit-cost" : domain.module === "cost-explorer" && /ri\/sp|预留|覆盖率/i.test(message) ? "commitments" : domain.module;
              const snapshots = await Promise.all(scope.map(async account => ({ ...this.store.query(identity.userId, module, { account: account as typeof accounts[number], period: /上月/.test(message) ? "previous" : "current", ...(/\bEC2\b/i.test(message) ? { service: "EC2" as const } : {}) }), queryAccount: account })));
              return { tool: domain.name, category: domain.category, readonly: true, summary: modules[module].title + " · " + scope.join(" / "), data: { snapshots } };
            },
          }));
          const registry = new ToolRegistry(getAwsProvider(), identity.modulePermissions, definitions);
          const state = Annotation.Root({ calls: Annotation<ToolCall[]>(), names: Annotation<string[]>(), answer: Annotation<string>() });
          const graph = new StateGraph(state)
            .addNode("plan", async () => {
              // Real model planning is constrained to this request's authorized tool catalog.
              const plan = client.planTools ? await client.planTools(message + "；账号范围：" + scope.join(",") + "；上一轮：" + session.message, registry) : undefined;
              const planned = plan?.flatMap(step => step.tools) ?? registry.names();
              if (planned.some(name => !registry.names().includes(name))) throw new ModuleError("模型计划包含未授权工具", 403);
              if (!planned.length) throw new ModuleError("模型未能选出工具，请补充查询目标或模块", 422);
              return { names: [...new Set(planned)] };
            })
            .addNode("tools", async s => ({ calls: await Promise.all(s.names.map(async name => ({ name, result: await registry.run(name) }))) }))
            .addNode("summarize", async s => ({ answer: client instanceof MockModelClient ? this.summarize(s.calls) : await client.complete({ message: message + "。请用中文，仅依据工具证据总结，标注假数据，不把相关性当因果。" }, registry, s.calls) }))
            .addEdge(START, "plan").addEdge("plan", "tools").addEdge("tools", "summarize").addEdge("summarize", END).compile();
          const analyzed = await graph.invoke({ names: [], calls: [], answer: "" });
          let change;
          if (write) {
            if (!identity.modulePermissions.includes("Delivery")) throw new ModuleError("没有变更审批权限", 403);
            if (scope.length !== 1) { session.pending = message; result = { ...clarify("变更必须指定一个账号，请选择生产或测试；目前尚未创建计划或执行。"), tool_calls: analyzed.calls }; }
            else {
              const certificate = /证书/.test(message), module = certificate ? "certificates" : "waf";
              if (!identity.modulePermissions.includes(modules[module].permission)) throw new ModuleError("没有目标模块权限", 403);
              const rows = this.store.query(identity.userId, module, { account: scope[0] as typeof accounts[number] }).items as { id: string; domain?: string; name?: string }[];
              const cidr = message.match(/\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/)?.[0];
              if (!certificate && !cidr) { session.pending = message; result = clarify("请提供要封禁或解封的 IPv4 地址/CIDR，例如 198.51.100.7/32。"); }
              else {
                const explicit = message.match(/(?:cert|acl)-\d+/)?.[0];
                const domain = message.match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,}\b/i)?.[0];
                const target = rows.find(row => explicit ? row.id === explicit : domain && certificate ? row.domain === domain : row.domain ? message.includes(row.domain) : message.includes(row.name ?? "")) ?? (rows.length === 1 && !explicit && !domain ? rows[0] : undefined);
                if (!target) { session.pending = message; result = clarify("无法唯一确定变更资源，请提供证书 ID 或 WAF ACL ID。"); }
                else {
                  const type: ChangeInput["type"] = certificate ? /部署/.test(message) ? "deploy_certificate" : /验证/.test(message) ? "validate_certificate" : "renew_certificate" : /解封|移除/.test(message) ? "unblock_ip" : "block_ip";
                  change = this.store.createChange(identity.userId, { type, target: target.id, cidr, reason: message.slice(0, 500), key: "chat-" + createHash("sha256").update(key + ":" + input.request_id).digest("hex") });
                }
              }
            }
          }
          if (!result) { session.pending = undefined; result = { mode: "mock", conversation_id: input.conversation_id, accounts: scope, planner: client instanceof MockModelClient ? "demo-rule" : "model-with-coverage-check", answer: analyzed.answer + (change ? "\n已生成待审批变更，尚未执行。请核对计划后人工批准，再单独确认模拟执行。" : ""), tool_calls: analyzed.calls, change }; }
          session.scope = scope; session.message = selected.map(domain => modules[domain.module].title).join("、") + "；" + message;
        }
      }
      session.replay.set(input.request_id, { input: encoded, result });
      if (session.replay.size > 100) session.replay.delete(session.replay.keys().next().value!);
      this.sessions.delete(key); this.sessions.set(key, session);
      if (this.sessions.size > 500) this.sessions.delete(this.sessions.keys().next().value!);
      return structuredClone(result);
    } finally { this.active.delete(key); }
  }
  private summarize(calls: ToolCall[]) {
    const lines = ["已完成只读联动查询（假数据；模拟模型总结）。"];
    for (const call of calls) {
      lines.push(call.result.summary);
      const snapshots = call.result.data.snapshots as (ReturnType<ModuleStore["query"]> & { queryAccount: string })[];
      for (const snapshot of snapshots) {
        const account = snapshot.items[0] as Record<string, unknown> | undefined;
        lines.push(`${snapshot.queryAccount ?? account?.account}：${snapshot.items.length} 条记录` + (snapshot.summary.total !== undefined ? `，费用 $${Number(snapshot.summary.total).toFixed(2)}` : ""));
        if (call.name === "query_cluster_status") for (const row of snapshot.items as { name: string; status: string; ready: number; desired: number }[]) lines.push(`${row.name}：${row.status}。请查看下方 Pod、事件和日志证据，当前快照不能证明唯一根因。`);
        if (call.name === "query_aws_health") for (const row of snapshot.items as { title: string; state: string }[]) lines.push(`${row.title}（${row.state}），需要与集群发生时间进一步核对。`);
        if (call.name === "query_certificates") for (const row of snapshot.items as { domain: string; state: string; remainingDays: number }[]) lines.push(`${row.domain}：${row.state}，剩余 ${row.remainingDays} 天。`);
        if (call.name === "query_waf") for (const row of snapshot.items as { name: string; blockCount: number }[]) lines.push(`${row.name}：${row.blockCount} 个封禁网段；本次查询未修改规则。`);
      }
      if (call.name === "query_service_cost") lines.push(`所选账号合计：$${snapshots.reduce((sum, snapshot) => sum + Number(snapshot.summary.total ?? 0), 0).toFixed(2)}（USD；模拟账单）。`);
    }
    lines.push("跨账号结果按账号分别保留；费用与集群状态只能作为关联线索，不能据此断定因果。");
    return lines.join("\n");
  }
}
