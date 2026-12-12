import { accounts } from "./catalog.js";
import type { ModuleStore } from "./store.js";

export type Topic = "eks" | "logs" | "cost" | "health" | "certificates" | "waf";
export type ChatContext = {
  accounts: string[]; topics: Topic[]; cluster?: string; workload?: string; pod?: string; namespace?: string;
  resourceResolved?: boolean;
  investigationScenario?: import("../operations/service.js").Scenario;
  service?: "EC2" | "EKS" | "CloudWatch"; period: "current" | "previous"; comparePrevious: boolean; logMinutes: number;
};
const matchers: [Topic, RegExp][] = [["logs", /日志|logs?/i], ["eks", /集群|节点|pod|eks|render|资源|pending/i], ["cost", /费用|成本|账单|cost|finops|spend|ri\/sp|覆盖率/i], ["health", /health|健康事件|维护事件|云事件/i], ["certificates", /证书|ssl|certificate|域名/i], ["waf", /waf|黑名单|封禁|解封|ipset|防火墙/i]];
function topics(text: string): Topic[] {
  const result = matchers.filter(([, regex]) => regex.test(text)).map(([topic]) => topic);
  return result.includes("logs") || (result.includes("cost") && !/集群|节点|pod|资源|pending/i.test(text)) ? result.filter(topic => topic !== "eks") : result;
}
function scope(text: string) {
  if (/多账号|两个账号|所有账号|全部账号|跨账号/.test(text)) return [...accounts];
  return accounts.filter(account => account.endsWith("prd") ? /\bprd\b|生产/i.test(text) : /\bstg\b|测试/i.test(text));
}
type Resolution = { context: ChatContext; effective: string; source?: string; question?: string; canceled?: boolean };
export function resolveChatContext(message: string, prior: ChatContext | undefined, pending: string | undefined, picker: string[] | undefined, store: ModuleStore): Resolution {
  message = message.replace(/上个月/g, "上月").replace(/这个月|这月/g, "本月").replace(/最近半小时/g, "最近30分钟").replace(/最近(一|两|二|三)(小时|分钟)/g, (_text, number: string, unit: string) => "最近" + ({ 一: 1, 两: 2, 二: 2, 三: 3 }[number] ?? 1) + unit);
  const freshTopics = topics(message);
  const canceled = /取消|不继续|不用了|新话题|重新开始/.test(message);
  const freshQuery = /查询|先查|改查|查一下|看看/.test(message) && !/续期|验证证书|部署证书|封禁|解封/.test(message);
  const changedTopic = /改查|先查|换个|另外|费用|证书|waf|health/i.test(message) && freshTopics.length && pending && topics(pending).length && !freshTopics.some(topic => topics(pending).includes(topic));
  const effective = pending && !canceled && !freshQuery && !changedTopic ? pending + "；" + message : message;
  const explicitScope = scope(message), pendingScope = scope(effective);
  const selectedScope = explicitScope.length ? explicitScope : pendingScope.length ? pendingScope : picker?.length ? picker : prior?.accounts ?? [];
  const changedScope = JSON.stringify(selectedScope) !== JSON.stringify(prior?.accounts ?? []);
  let selectedTopics = topics(effective);
  if (/全面检查|全部模块|所有模块/.test(effective)) selectedTopics = ["eks", "health", "cost", "certificates", "waf"];
  if (!selectedTopics.length && !canceled) selectedTopics = prior?.topics ?? [];
  const inherited = prior && !canceled ? structuredClone(prior) : undefined;
  const context: ChatContext = { accounts: selectedScope, topics: selectedTopics, period: inherited?.period ?? "current", comparePrevious: false, logMinutes: inherited?.logMinutes ?? 60 };
  if (selectedTopics.some(topic => topic === "logs" || topic === "eks")) {
    context.resourceResolved = inherited?.resourceResolved;
    context.cluster = changedScope ? undefined : inherited?.cluster;
    context.pod = changedScope ? undefined : inherited?.pod;
    context.workload = inherited?.workload; context.namespace = inherited?.namespace;
    const field = (pattern: RegExp) => message.match(pattern)?.[1] ?? effective.match(pattern)?.[1];
    const cluster = field(/\b(render-(?:prd|stg)|[a-z0-9_-]+-cluster|cluster-\d+)\b/i) ?? field(/(?:集群|cluster)\s+([a-z0-9][a-z0-9_-]*)/i);
    const workload = field(/\b(render-(?:api|worker)(?:-\d+)?)\b/i) ?? field(/(?:工作负载|deployment)\s+([a-z0-9][a-z0-9_-]*)/i);
    const rawPod = field(/(?:pod)\s+([a-z0-9][a-z0-9_-]*)\b/i);
    const pod = rawPod && !["pending", "running", "status", "logs"].includes(rawPod.toLowerCase()) ? rawPod : undefined;
    const namespace = field(/(?:命名空间|namespace)\s*([a-z0-9][a-z0-9_-]*)/i);
    if (cluster) { context.cluster = cluster; context.pod = undefined; context.workload = undefined; }
    if (workload) { context.workload = workload.replace(/-\d+$/, ""); context.pod = /-\d+$/.test(workload) ? workload : undefined; }
    if (pod) { context.pod = pod; context.workload = pod.replace(/-\d+$/, ""); }
    if (namespace) context.namespace = namespace;
    if (/所有工作负载|全部工作负载|全部\s*pod|所有\s*pod/i.test(effective)) { context.workload = undefined; context.pod = undefined; }
    if (/所有集群|全部集群/.test(effective)) context.cluster = undefined;
    if (/所有命名空间|全部命名空间/.test(effective)) context.namespace = undefined;
    const minutes = message.match(/最近\s*(\d+)\s*(分钟|小时)/) ?? effective.match(/最近\s*(\d+)\s*(分钟|小时)/);
    if (minutes) context.logMinutes = Number(minutes[1]) * (minutes[2] === "小时" ? 60 : 1);
    if (context.logMinutes < 1 || context.logMinutes > 1440) return { context, effective, question: "日志演示支持最近 1 分钟至 24 小时，请缩小时间范围。" };
  }
  if (selectedTopics.includes("cost")) {
    context.service = /全部服务|所有服务/.test(effective) ? undefined : effective.match(/\b(EC2|EKS|CloudWatch)\b/i)?.[1] as ChatContext["service"] ?? (inherited?.topics.includes("cost") ? inherited.service : undefined);
    if (context.service) context.service = ({ ec2: "EC2", eks: "EKS", cloudwatch: "CloudWatch" } as const)[context.service.toLowerCase() as "ec2" | "eks" | "cloudwatch"];
    if (/本月|当月/.test(effective)) context.period = "current";
    if (/上月/.test(effective)) context.period = "previous";
    context.comparePrevious = /本月|当月|上月/.test(effective) ? /对比|相比|比较|环比/.test(effective) && /上月/.test(effective) : Boolean(inherited?.topics.includes("cost") && inherited.comparePrevious);
  }
  const source = explicitScope.length ? "message" : picker?.length ? "picker" : "conversation";
  if (canceled) return { context: { ...context, topics: [], accounts: [] }, effective: message, source, question: "已结束当前追问。请说明新的账号和查询目标。", canceled: true };
  if (!selectedScope.length) return { context, effective, source, question: "请指定 wallpaper-prd（生产）、wallpaper-stg（测试），或两个账号一起查询。" };
  if (/上月/.test(effective) && !selectedTopics.includes("cost")) return { context, effective, source, question: "“对比上月”是指费用还是其他指标？当前日志仅有最近 24 小时的模拟数据，不能用它推断上月情况。" };
  if (!selectedTopics.length) return { context, effective, source, question: "你想继续查询集群、日志、AWS Health、费用、证书还是 WAF？" };
  if (selectedTopics.includes("logs") || selectedTopics.includes("eks")) {
    const clusters = store.clusterItems().filter(row => selectedScope.includes(row.account));
    if (context.cluster && !clusters.some(row => row.name === context.cluster || row.id === context.cluster)) return { context, effective, source, question: "所选账号中未找到这个集群，请核对账号及集群名；不会自动切到其他资源。" };
    const targets = clusters.filter(row => !context.cluster || row.name === context.cluster || row.id === context.cluster);
    const matched = targets.flatMap(row => row.pods).filter(pod => (!context.namespace || pod.namespace === context.namespace) && (!context.pod || pod.name === context.pod) && (!context.workload || pod.name.startsWith(context.workload + "-")));
    if ((context.workload || context.pod || context.namespace) && !matched.length) return { context, effective, source, question: "未找到匹配的工作负载、Pod 或命名空间，请提供有效资源名称。" };
    if (selectedTopics.includes("logs") && !context.cluster && !context.workload && !context.pod && !inherited?.resourceResolved) return { context, effective, source, question: "要查哪个集群或工作负载的日志？例如 render-prd、render-worker；也可先查询集群再继续追问。" };
    if (!context.cluster && targets.length === 1 && !context.workload && !context.pod) context.cluster = targets[0].name;
    context.resourceResolved = true;
  }
  return { context, effective, source };
}

export function contextualSnapshot(store: ModuleStore, owner: string, module: Parameters<ModuleStore["query"]>[1], context: ChatContext, account: string, logs = false) {
  const snapshot = { ...store.query(owner, module, { account, period: context.period, service: context.service }), queryAccount: account, queryContext: context };
  if (module !== "eks") return snapshot;
  let clusters = store.clusterItems().filter(row => row.account === account && (!context.cluster || context.cluster === row.name || context.cluster === row.id));
  if (logs) {
    const collected = Date.now();
    const items = clusters.flatMap(cluster => cluster.pods.filter(pod => (!context.pod || pod.name === context.pod) && (!context.workload || pod.name.startsWith(context.workload + "-")) && (!context.namespace || pod.namespace === context.namespace)).flatMap(pod => [5, 30, 90].filter(minutes => minutes <= context.logMinutes).map(minutes => ({ account, cluster: cluster.name, namespace: pod.namespace, pod: pod.name, workload: pod.name.replace(/-\d+$/, ""), timestamp: new Date(collected - minutes * 60_000).toISOString(), level: pod.status === "Pending" ? "WARN" : "INFO", message: pod.status === "Pending" ? "Worker awaiting scheduling capacity" : "Request processed; worker ready", mock: true }))));
    return { ...snapshot, items, summary: { source: "模拟工作负载日志", windowMinutes: context.logMinutes, rows: items.length } };
  }
  if (context.workload || context.pod || context.namespace) clusters = clusters.map(cluster => ({ ...cluster, pods: cluster.pods.filter(pod => (!context.pod || pod.name === context.pod) && (!context.workload || pod.name.startsWith(context.workload + "-")) && (!context.namespace || pod.namespace === context.namespace)) }));
  return { ...snapshot, items: clusters };
}
