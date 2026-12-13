import { runDshPlatform } from "../agent/dsh/platform.js";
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
import { contextualSnapshot, resolveChatContext, type ChatContext } from "./chatContext.js";
import { WorkspaceStore } from "./workspaceStore.js";
import { OperationsService, type Scenario } from "../operations/service.js";
import { GovernedModel } from "../agent/modelGovernance.js";

export const platformChatSchema = z.object({ channel: z.literal("platform"), message: z.string().trim().min(1).max(4000), conversation_id: z.string().min(1).max(100), request_id: z.string().min(1).max(100), accounts: z.array(z.enum(accounts)).max(2).optional() }).strict();
type Input = z.infer<typeof platformChatSchema>;
type Session = { scope: string[]; message: string; context?: ChatContext; pending?: string; replay: Map<string, { input: string; result: unknown }> };
export type ChatEvent = { type: string; seq: number; time: string; [key: string]: unknown };
export type ChatStreamOptions = { signal?: AbortSignal; onEvent?: (event: ChatEvent) => void | Promise<void> };
const domains: { module: ModuleName; name: string; category: "EKS" | "FinOps" | "Resource" | "Log"; words: RegExp }[] = [
  { module: "eks", name: "query_cluster_status", category: "EKS", words: /集群|节点|pod|eks|render|资源|日志|pending/i },
  { module: "health", name: "query_aws_health", category: "Resource", words: /health|健康事件|维护事件|云事件/i },
  { module: "cost-explorer", name: "query_service_cost", category: "FinOps", words: /费用|成本|账单|cost|finops|spend|ri\/sp|单位成本/i },
  { module: "certificates", name: "query_certificates", category: "Resource", words: /证书|ssl|certificate|域名/i },
  { module: "waf", name: "query_waf", category: "Resource", words: /waf|黑名单|封禁|解封|ipset|防火墙/i },
  { module: "eks", name: "query_logs", category: "Log", words: /日志|logs?/i },
];
export class PlatformChat {
  private active = new Set<string>();
  constructor(private store: ModuleStore, private model: () => ModelClient = getModelClient, readonly workspace = new WorkspaceStore(), private investigations?: OperationsService) {}
  isActive(owner: string, id: string) { return this.active.has(JSON.stringify([owner, id])); }
  async chat(input: Input, identity: UserIdentity, options: ChatStreamOptions = {}) {
    const leaseController = new AbortController();
    options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, leaseController.signal]) : leaseController.signal };
    let heartbeat: NodeJS.Timeout | undefined;
    let eventQueue = Promise.resolve();
    const trace: ChatEvent[] = [];
    const progress: Record<string, any> = { answer: "", tool_calls: [], trace };
    let tracking = false, checkpoint = 0;
    let seq = 0, streamedAnswer = false;
    const emit = (type: string, data: Record<string, unknown> = {}) => {
      const operation = eventQueue.then(async () => {
      options.signal?.throwIfAborted();
      const event: ChatEvent = { ...data, type, seq: ++seq, time: new Date().toISOString() };
      if (!["delta", "done"].includes(type)) { const { result: _result, ...metadata } = event; trace.push(metadata); }
      if (type === "delta") progress.answer += String(data.text ?? "");
      if (type === "tool_result") {
        let call = progress.tool_calls.find((item: ToolCall) => item.name === data.tool);
        if (!call) { call = { name: data.tool, result: { tool: data.tool, category: domains.find(domain => domain.name === data.tool)?.category, readonly: true, summary: data.tool, data: { snapshots: [] } } }; progress.tool_calls.push(call); }
        call.result.data.snapshots.push(data.result);
      }
      if (tracking && (type !== "delta" || Date.now() - checkpoint > 200)) { await this.workspace.progress(identity.userId, input.conversation_id, input.request_id, progress); checkpoint = Date.now(); }
      await options.onEvent?.(event);
      });
      eventQueue = operation.catch(error => { leaseController.abort(error); });
      return operation;
    };
    const output = async (answer: string, mock = true) => {
      await emit("answer_start", { mode: mock ? "mock-chunks" : "buffered", label: mock ? "模拟结论分段输出" : "模型完整回答分段传输" });
      for (const chunk of answer.match(/.{1,32}|\n/gs) ?? []) {
        await emit("delta", { text: chunk });
        if (options.onEvent && mock) await new Promise<void>((resolve, reject) => {
          const done = () => { options.signal?.removeEventListener("abort", cancel); resolve(); };
          const timer = setTimeout(done, 20);
          const cancel = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", cancel); reject(options.signal?.reason); };
          options.signal?.addEventListener("abort", cancel, { once: true });
        });
      }
      streamedAnswer = true;
    };
    const key = JSON.stringify([identity.userId, input.conversation_id]);
    if (this.active.has(key)) throw new ModuleError("当前会话正在处理，请稍后重试", 409);
    this.active.add(key);
    try {
    await this.workspace.ensure(identity.userId, input.conversation_id, input.message);
    const session: Session = await this.workspace.session(identity.userId, input.conversation_id, input.request_id);
    const encoded = JSON.stringify(input), previous = session.replay.get(input.request_id);
    if (previous) {
      if (previous.input !== encoded) throw new ModuleError("请求编号已用于其他问题", 409);
      const cached = previous.result as { tool_calls: ToolCall[]; change?: unknown };
      if (cached.tool_calls.some(call => !identity.modulePermissions.includes(call.result.category) || (call.name === "query_logs" && !identity.modulePermissions.includes("EKS"))) || (cached.change && !identity.modulePermissions.includes("Delivery"))) throw new ModuleError("当前权限不允许读取该请求结果", 403);
      await emit("replay", { label: "复用相同请求结果，未重新调用工具或创建变更" });
      const replayed = structuredClone(previous.result) as { answer: string; trace?: ChatEvent[] };
      await output(replayed.answer); replayed.trace = trace;
      await emit("done", { result: replayed });
      return replayed;
    }
    try {
      Object.assign(session, await this.workspace.start(identity.userId, input.conversation_id, input.request_id, encoded, input.message)); tracking = true;
      heartbeat = setInterval(() => { this.workspace.heartbeat(identity.userId, input.conversation_id, input.request_id).catch(error => leaseController.abort(error)); }, 10000); heartbeat.unref();
      const dshMode = process.env.AGENT_RUNTIME === "dsh";
      const rawModel: ModelClient = dshMode ? new MockModelClient() : this.model();
      const client: ModelClient = rawModel instanceof MockModelClient ? rawModel : new GovernedModel(rawModel);
      if (client instanceof GovernedModel) progress.modelMetrics = client.metrics;
      const resolution = resolveChatContext(input.message, session.context, session.pending, input.accounts, this.store);
      const { context, effective: message } = resolution;
      const scope = context.accounts;
      await emit("account", { accounts: scope, source: resolution.source, label: scope.length ? "已识别查询账号" : "需要补充账号" });
      await emit("context", { context, label: "当前上下文：" + [context.cluster, context.workload, context.pod, context.namespace, context.service, context.comparePrevious ? "本月对比上月" : context.period === "previous" ? "上月" : context.topics.includes("logs") ? `最近 ${context.logMinutes} 分钟` : "本月/当前快照"].filter(Boolean).join(" · ") });
      const clarify = (answer: string) => ({ mode: "mock", conversation_id: input.conversation_id, answer, needs_clarification: true, tool_calls: [], accounts: scope, context,
        clarification_choices: !scope.length ? ["wallpaper-prd", "wallpaper-stg", "两个账号"] : /上月/.test(answer) ? ["费用"] : /日志|集群|资源|工作负载/.test(answer) ? ["render-prd", "render-stg", "render-worker"] : [] });
      let result: unknown;
      const semanticKind = !dshMode && client instanceof GovernedModel && rawModel.classify ? await client.classify(message + "；上下文：" + JSON.stringify(context), options.signal) : undefined;
      const investigationScenario: Scenario | undefined = semanticKind ? (semanticKind === "normal" ? undefined : semanticKind as Scenario) : /数据库|慢查询|RDS|ElastiCache|DynamoDB/i.test(message) ? "database" : /变更评审|变更风险|Terraform|评审.*PR/i.test(message) ? "change_review" : /降噪|告警噪声|重复告警/.test(message) ? "noise" : /OOM|内存异常/i.test(message) ? "oom" : /CrashLoop|启动失败|反复崩溃/i.test(message) ? "crashloop" : /发布.*(异常|故障|崩溃)|最近发布.*分析/.test(message) ? "release_change" : /RCA|根因|故障分析|排查.*异常/i.test(message) ? "capacity" : /继续(分析|调查|验证|排查)/.test(message) ? session.context?.investigationScenario : undefined;
      const semanticPlanNeeded = !(client instanceof MockModelClient) && resolution.question === "你想继续查询集群、日志、AWS Health、费用、证书还是 WAF？";
      if (dshMode && scope.length && !/续期|更新证书|验证证书|部署证书|封禁|解封|加入黑名单|添加黑名单|移除黑名单|删除|扩容|重启|回滚|缩容|修改|delete|restart|scale/i.test(message) && !/未找到|资源名称/.test(resolution.question ?? "")) {
        const dsh = await runDshPlatform(this.store,identity,context,message+"\n上一轮话题："+session.message,emit,options.signal);
        streamedAnswer = dsh.streamed;
        result = {mode:"mock",conversation_id:input.conversation_id,accounts:scope,context,answer:dsh.answer,tool_calls:dsh.tool_calls,runtime:dsh.runtime};
        session.pending=undefined; session.context=context; session.scope=scope; session.message=message;
      }
      else if (investigationScenario && scope.length && !/未找到|资源名称/.test(resolution.question ?? "")) {
        if (!identity.modulePermissions.includes("AIOps")) throw new ModuleError("没有调查权限", 403);
        const service = this.investigations ??= new OperationsService(undefined, this.model);
        const runs = [];
        const incident = !["database", "change_review", "noise"].includes(investigationScenario);
        for (const account of scope) {
          await emit("plan_start", { account, label: "共享 Agent 动态调查 · " + investigationScenario });
          const target = incident ? this.store.clusterItems().find(cluster => cluster.account === account && (!context.cluster || [cluster.name,cluster.id].includes(context.cluster))) : undefined;
          if (incident && !target) throw new ModuleError("当前账号没有匹配的目标集群，请明确账号和集群范围",422);
          const run = await service.execute(identity, investigationScenario, "chat", account, message, { executionKey: JSON.stringify([identity.userId, input.conversation_id, input.request_id, account]), clusterName: target?.name, workload: context.workload, namespace: context.namespace, pod: context.pod, signal: options.signal, onEvent: event => { void emit("investigation", { account, label: event.detail, step: event.step, status: event.status }).catch(() => {}); } });
          if (run.status !== "completed" || !run.result) throw new ModuleError("共享调查失败，请查看任务轨迹；未生成成功结论", 502);
          runs.push(run);
        }
        context.investigationScenario = investigationScenario;
        if (incident) {
          // Keep only resource identifiers actually returned by the scoped tools.
          const data = runs.flatMap(run => run.result!.tool_calls.filter(call => call.name === "query_cluster_status").map(call => call.result.data));
          const pods = data.flatMap(item => Array.isArray(item.pods) ? item.pods as Record<string,unknown>[] : []);
          const common = (field: string) => { const values = [...new Set(pods.map(pod => pod[field]).filter((value): value is string => typeof value === "string" && Boolean(value)))]; return values.length === 1 ? values[0] : undefined; };
          context.workload = common("workload"); context.namespace = common("namespace");
          const clusters = [...new Set(data.flatMap(item => Array.isArray(item.clusters) ? (item.clusters as { name?: string }[]).map(cluster => cluster.name).filter((name): name is string => Boolean(name)) : []))];
          context.cluster = clusters.length === 1 ? clusters[0] : undefined;
          context.resourceResolved = clusters.length > 0; context.topics = ["eks"];
          await emit("context", { context, label: "调查证据已定位资源，后续日志查询将沿用当前范围" });
        }
        session.pending = undefined; session.context = context; session.scope = scope; session.message = message;
        result = { mode: "mock", conversation_id: input.conversation_id, accounts: scope, context, answer: runs.map(run => run.account + "\n" + run.result!.answer).join("\n\n"), tool_calls: runs.flatMap(run => run.result!.tool_calls), investigations: runs.map(run => ({ id: run.id, account: run.account, report: run.result!.rca_report, ...run.result!.investigation })) };
      }
      else if (resolution.question && !semanticPlanNeeded) { session.pending = resolution.canceled ? undefined : message; result = clarify(resolution.question); session.context = context; }
      else {
        const demo = client instanceof MockModelClient;
        const namesByTopic = { eks: "query_cluster_status", logs: "query_logs", cost: "query_service_cost", health: "query_aws_health", certificates: "query_certificates", waf: "query_waf" };
        let selected = domains.filter(domain => context.topics.some(topic => namesByTopic[topic] === domain.name));
        const write = /续期|更新证书|验证证书|部署证书|封禁|解封|加入黑名单|添加黑名单|移除黑名单/.test(message);
        if (!demo && !write) selected = domains.filter(domain => identity.modulePermissions.includes(modules[domain.module].permission) && identity.modulePermissions.includes(domain.category));
        if (/删除|扩容|重启|回滚|缩容|修改|delete|restart|scale/i.test(message)) result = { ...clarify("当前演示仅支持证书续期、验证、部署和 WAF 封禁/解封的待审批计划。这项变更尚无执行器，不会执行；请换用受支持的变更类型。"), needs_clarification: false };
        else if (!selected.length) { session.pending = message; result = clarify("你想查询集群、AWS Health、费用、证书还是 WAF？变更请说明账号、目标及操作。"); }
        else {
          for (const domain of selected) if (!identity.modulePermissions.includes(modules[domain.module].permission) || !identity.modulePermissions.includes(domain.category)) throw new ModuleError("没有" + modules[domain.module].title + "或日志模块权限", 403);
          await emit("authorization", { status: "passed", label: "模块权限检查通过；仅开放授权工具" });
          const definitions: ToolDefinition[] = selected.map(domain => ({
            manifest: { name: domain.name, category: domain.category, description: modules[domain.module].title + "：" + domain.words.source, readOnly: true, examples: [], phases: ["query"] }, keywords: [""],
            handler: async () => {
              const module = domain.module === "cost-explorer" && /单位成本/.test(message) ? "unit-cost" : domain.module === "cost-explorer" && /ri\/sp|预留|覆盖率/i.test(message) ? "commitments" : domain.module;
              const title = domain.name === "query_logs" ? "工作负载日志" : modules[module].title;
              const snapshots = await Promise.all(scope.map(async account => {
                await emit("tool_start", { tool: domain.name, account, label: "查询" + title });
                options.signal?.throwIfAborted();
                const base = contextualSnapshot(this.store, identity.userId, module, context, account, domain.name === "query_logs");
                const snapshot = domain.category === "FinOps" && context.comparePrevious ? (() => {
                  const current = contextualSnapshot(this.store, identity.userId, module, { ...context, period: "current" }, account);
                  const previous = contextualSnapshot(this.store, identity.userId, module, { ...context, period: "previous" }, account);
                  const total = Number(current.summary.total), before = Number(previous.summary.total);
                  return { ...base, items: [{ account, current: Number(total.toFixed(2)), previous: Number(before.toFixed(2)), delta: Number((total - before).toFixed(2)), changePercent: before ? Number(((total - before) / before * 100).toFixed(2)) : 0, service: context.service ?? "全部服务", currency: "USD" }], summary: { ...current.summary, period: "comparison", previous: before }, comparison: { current: total, previous: before } };
                })() : base;
                await emit("tool_result", { tool: domain.name, account, count: snapshot.items.length, label: "查询完成", result: snapshot });
                return snapshot;
              }));
              return { tool: domain.name, category: domain.category, readonly: true, summary: title + " · " + scope.join(" / "), data: { snapshots } };
            },
          }));
          const registry = new ToolRegistry(getAwsProvider(), identity.modulePermissions, definitions);
          const state = Annotation.Root({ calls: Annotation<ToolCall[]>(), names: Annotation<string[]>(), answer: Annotation<string>() });
          const graph = new StateGraph(state)
            .addNode("plan", async () => {
              // Real model planning is constrained to this request's authorized tool catalog.
              await emit("plan_start", { label: demo ? "演示规划器选择模块工具" : "本地模型正在规划授权工具" });
              options.signal?.throwIfAborted();
              const plan = client.planTools ? await client.planTools(message + "；已解析上下文：" + JSON.stringify(context) + "；上一轮：" + session.message, registry, options.signal) : undefined;
              const planned = plan?.flatMap(step => step.tools) ?? registry.names();
              if (planned.some(name => !registry.names().includes(name))) throw new ModuleError("模型计划包含未授权工具", 403);
              if (!planned.length) throw new ModuleError("模型未能选出工具，请补充查询目标或模块", 422);
              const names = [...new Set(planned)];
              context.topics = context.topics.filter(topic => names.includes(namesByTopic[topic]));
              for (const topic of Object.keys(namesByTopic) as (keyof typeof namesByTopic)[]) if (names.includes(namesByTopic[topic]) && !context.topics.includes(topic)) context.topics.push(topic);
              await emit("plan", { tools: names, accounts: scope, planner: demo ? "demo-rule" : "model", label: "工具计划已校验，将按账号并行取证" });
              return { names };
            })
            .addNode("tools", async s => ({ calls: await Promise.all(s.names.map(async name => ({ name, result: await registry.run(name) }))) }))
            .addNode("summarize", async s => {
              await emit("correlation", { accounts: scope, tools: s.names, label: scope.length > 1 ? "按账号保留证据，比较状态、费用与影响范围；关联不等于因果" : "汇总当前账号工具证据" });
              const request = { message: message + "；查询上下文：" + JSON.stringify(context) + "。请用中文，仅依据工具证据总结，标注假数据，不把相关性当因果。" };
              if (!demo && client.streamComplete && options.onEvent) {
                await emit("answer_start", { mode: "model-stream", label: "本地模型增量输出" });
                let answer = "";
                for await (const text of client.streamComplete(request, registry, s.calls, options.signal)) { answer += text; await emit("delta", { text }); }
                streamedAnswer = true; return { answer };
              }
              const answer = demo ? this.summarize(s.calls) : await client.complete(request, registry, s.calls);
              await output(answer, demo); return { answer };
            })
            .addEdge(START, "plan").addEdge("plan", "tools").addEdge("tools", "summarize").addEdge("summarize", END).compile();
          const analyzed = await graph.invoke({ names: [], calls: [], answer: "" });
          let change;
          if (write) {
            options.signal?.throwIfAborted();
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
                  await emit("change", { id: change.id, status: change.status, label: "仅创建待审批计划，尚未执行" });
                }
              }
            }
          }
          if (!result) { session.pending = undefined; result = { mode: "mock", conversation_id: input.conversation_id, accounts: scope, context, planner: client instanceof MockModelClient ? "demo-rule" : "model-with-coverage-check", answer: analyzed.answer + (change ? "\n已生成待审批变更，尚未执行。请核对计划后人工批准，再单独确认模拟执行。" : ""), tool_calls: analyzed.calls, change }; }
          session.context = context;
          session.scope = scope; session.message = selected.map(domain => modules[domain.module].title).join("、") + "；" + message;
        }
      }
      const response = result as { answer: string; trace?: ChatEvent[] };
      // Clarification can replace a preliminary read-only summary; done carries the authoritative text.
      if (!streamedAnswer) await output(response.answer, rawModel instanceof MockModelClient);
      response.trace = trace;
      if (client instanceof GovernedModel) Object.assign(response, { modelMetrics: client.metrics });
      const { replay: _replay, ...saved } = session;
      await this.workspace.finish(identity.userId, input.conversation_id, input.request_id, saved, response); tracking = false;
      await emit("done", { result });
      return structuredClone(result);
    } catch (error) { if (tracking) await this.workspace.interrupt(identity.userId, input.conversation_id, input.request_id, progress); throw error; }
    finally { clearInterval(heartbeat); }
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
        if (call.name === "query_logs") {
          const rows = snapshot.items as { cluster: string; pod: string; level: string; message: string }[];
          lines.push(`最近 ${snapshot.summary.windowMinutes} 分钟的模拟日志：${rows.length} 条，WARN ${rows.filter(row => row.level === "WARN").length} 条。`);
          for (const row of rows.slice(0, 3)) lines.push(`${row.cluster}/${row.pod} · ${row.level} · ${row.message}`);
          if (!rows.length) lines.push("当前筛选范围没有匹配日志；不能由此认定没有故障。");
        }
        if (snapshot.summary.period === "comparison") lines.push(`本月 $${Number(snapshot.summary.total).toFixed(2)}，上月 $${Number(snapshot.summary.previous).toFixed(2)}，差额 $${(Number(snapshot.summary.total) - Number(snapshot.summary.previous)).toFixed(2)}。`);
      }
      if (call.name === "query_service_cost") lines.push(`所选账号合计：$${snapshots.reduce((sum, snapshot) => sum + Number(snapshot.summary.total ?? 0), 0).toFixed(2)}（USD；模拟账单）。`);
    }
    lines.push("跨账号结果按账号分别保留；费用与集群状态只能作为关联线索，不能据此断定因果。");
    return lines.join("\n");
  }
}
