import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { accounts, type ModuleName } from "./catalog.js";

type Certificate = { id: string; account: string; domain: string; state: string; expiresAt: string; version: number; deployments: number };
type Acl = { id: string; account: string; name: string; version: number; blocks: string[] };
type Health = { id: string; account: string; service: string; title: string; severity: string; state: string; startsAt: string; impact: string };
export type ChangeInput = { type: "renew_certificate" | "validate_certificate" | "deploy_certificate" | "block_ip" | "unblock_ip"; target: string; cidr?: string; reason: string; key: string };
type Change = ChangeInput & { id: string; module: "certificates" | "waf"; account: string; version: number; status: "pending_approval" | "approved" | "rejected" | "executed"; createdAt: string };
type Audit = { id: string; module: string; action: string; target: string; time: string; actor: string; reason: string };
type State = { certificates: Certificate[]; acls: Acl[]; health: Health[]; changes: Change[]; audits: Audit[] };
export class ModuleError extends Error { constructor(message: string, readonly status = 409) { super(message); } }
export function normalizeCidr(value: string) {
  const [ip, rawPrefix, extra] = value.trim().split("/");
  const prefix = rawPrefix === undefined ? 32 : Number(rawPrefix);
  if (extra !== undefined || isIP(ip) !== 4 || (rawPrefix !== undefined && !/^\d{1,2}$/.test(rawPrefix)) || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new ModuleError("请输入有效 IPv4 或 IPv4 CIDR", 422);
  const address = ip.split(".").reduce((total, octet) => (total * 256 + Number(octet)) >>> 0, 0);
  const network = (address & (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)))) >>> 0;
  return [24, 16, 8, 0].map(shift => (network >>> shift) & 255).join(".") + "/" + prefix;
}
function seed(): State {
  const date = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  return {
    certificates: accounts.map((account, index) => ({ id: "cert-" + index, account, domain: index ? "stg.render.example.com" : "render.example.com", state: "issued", expiresAt: date(index ? 120 : 12), version: 1, deployments: 1 })),
    acls: accounts.map((account, index) => ({ id: "acl-" + index, account, name: "render-web-acl", version: 1, blocks: index ? [] : ["203.0.113.0/24"] })),
    health: [
      { id: "health-0", account: accounts[0], service: "EC2", title: "计划维护：渲染节点实例重启", severity: "warning", state: "open", startsAt: date(2), impact: "ap-northeast-1 · 2 台演示实例，建议维护前迁移任务" },
      { id: "health-1", account: accounts[1], service: "EKS", title: "集群版本升级提醒", severity: "info", state: "open", startsAt: date(14), impact: "测试集群 render-stg · 建议验证 API 兼容性" },
    ], changes: [], audits: [],
  };
}
export class ModuleStore {
  private data: { owner: string; state: State }[];
  private readonly path: string;
  constructor(path = process.env.PLATFORM_MODULES_DATA_FILE ?? ".platform-modules.json") {
    this.path = resolve(path); this.data = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : [];
  }
  private state(owner: string) {
    let entry = this.data.find(item => item.owner === owner);
    if (!entry) { entry = { owner, state: seed() }; this.data.push(entry); }
    return entry.state;
  }
  private transaction<T>(change: () => T): T {
    const previous = structuredClone(this.data);
    try { const result = change(); writeFileSync(this.path + ".tmp", JSON.stringify(this.data), { mode: 0o600 }); renameSync(this.path + ".tmp", this.path); return structuredClone(result); }
    catch (error) { this.data = previous; throw error; }
  }
  private audit(state: State, owner: string, module: string, action: string, target: string, reason: string) {
    state.audits.unshift({ id: randomUUID(), module, action, target, reason, actor: owner, time: new Date().toISOString() });
  }
  clusterItems() {
    return accounts.map((account, index) => ({ id: "cluster-" + index, account, name: index ? "render-stg" : "render-prd", region: "ap-northeast-1", status: index ? "Healthy" : "Warning", nodes: index ? 2 : 4, readyPods: index ? 5 : 7, totalPods: index ? 5 : 8,
      cpuPercent: index ? 31 : 84, memoryPercent: index ? 45 : 71,
      nodeItems: Array.from({ length: index ? 2 : 4 }, (_, node) => ({ name: (index ? "stg-node-" : "prd-node-") + (node + 1), status: "Ready", cpuPercent: (index ? [28, 34] : [80, 84, 88, 84])[node] })),
      pods: Array.from({ length: index ? 5 : 8 }, (_, pod) => ({ name: (pod < (index ? 2 : 6) ? "render-api-" : "render-worker-") + pod, namespace: "render", status: !index && pod === 7 ? "Pending" : "Running", restarts: 0 })),
      events: index ? ["Worker Ready"] : ["FailedScheduling: Insufficient cpu"], logs: index ? ["INFO Worker ready"] : ["WARN Worker awaiting scheduling capacity"] }));
  }
  query(owner: string, module: ModuleName, filter: { account?: string; search?: string; period?: string; service?: string; groupBy?: string }) {
    const state = this.state(owner), matches = (item: { account: string }) => !filter.account || item.account === filter.account;
    let items: unknown[] = [], summary: Record<string, unknown> = {}, blocks: { aclId: string; account: string; cidr: string }[] = [];
    if (module === "eks") { items = this.clusterItems().filter(matches); summary = { clusters: items.length, source: "模拟 EKS 快照" }; }
    else if (module === "health") { items = state.health.filter(matches); summary = { open: state.health.filter(matches).filter(item => item.state === "open").length, source: "模拟 AWS Health" }; }
    else if (module === "certificates") { items = state.certificates.filter(matches).map(item => ({ ...item, remainingDays: Math.ceil((Date.parse(item.expiresAt) - Date.now()) / 86_400_000) })); summary = { source: "模拟证书生命周期；无真实私钥" }; }
    else if (module === "waf") {
      items = state.acls.filter(matches).map(item => ({ ...item, blockCount: item.blocks.length, requests: item.account.endsWith("prd") ? 120000 : 18000, blockedRequests: item.blocks.length * 120 }));
      blocks = state.acls.filter(matches).flatMap(item => item.blocks.map(cidr => ({ aclId: item.id, account: item.account, cidr }))); summary = { source: "模拟 WAF 与 IP Set" };
    } else {
      const rows = accounts.flatMap((account, index) => ["EC2", "EKS", "CloudWatch"].map((service, serviceIndex) => {
        const current = (index ? [486.2, 228, 72.5] : [2194.8, 912, 320.4])[serviceIndex];
        const previous = (index ? [471, 228, 68] : [1850, 844, 280])[serviceIndex];
        return { account, service, current, previous, amount: filter.period === "previous" ? previous : current, currency: "USD", coverage: service === "CloudWatch" ? 0 : index ? 0.72 : 0.88, utilization: index ? 0.81 : 0.94 };
      })).filter(matches).filter(item => !filter.service || filter.service === item.service)
        .filter(item => !filter.search || (item.account + item.service).toLowerCase().includes(filter.search.toLowerCase()));
      const amount = rows.reduce((sum, item) => sum + item.amount, 0), previous = rows.reduce((sum, item) => sum + item.previous, 0);
      summary = { total: amount, previous, changePercent: previous ? (rows.reduce((sum, item) => sum + item.current, 0) - previous) / previous * 100 : 0, period: filter.period ?? "current", currency: "USD", source: "模拟账单；单位成本基于演示业务量" };
      if (module === "commitments") items = rows.filter(item => item.service !== "CloudWatch").map(item => ({ ...item, coveredAmount: item.amount * item.coverage, uncoveredAmount: item.amount * (1 - item.coverage) }));
      else if (module === "unit-cost") items = accounts.filter(account => (!filter.account || filter.account === account) && rows.some(row => row.account === account)).map(account => {
        const total = rows.filter(item => item.account === account).reduce((sum, item) => sum + item.amount, 0), requests = account.endsWith("prd") ? 9_600_000 : 2_400_000;
        return { account, amount: total, requests, perThousand: total / requests * 1000, currency: "USD" };
      });
      else {
        const key = filter.groupBy === "account" ? "account" : "service";
        items = [...new Set(rows.map(item => item[key]))].map(name => ({ name, amount: rows.filter(item => item[key] === name).reduce((sum, item) => sum + item.amount, 0), currency: "USD" }));
      }
    }
    if (filter.search && ["eks", "health", "certificates", "waf"].includes(module)) items = items.filter(item => JSON.stringify(item).toLowerCase().includes(filter.search!.toLowerCase()));
    return structuredClone({ mode: "mock", module, accounts, collectedAt: new Date().toISOString(), items, summary, blocks,
      changes: state.changes.filter(item => item.module === module && (!filter.account || item.account === filter.account)), audits: state.audits.filter(item => item.module === module) });
  }
  healthAction(owner: string, id: string, action: "acknowledged" | "resolved", reason: string) {
    return this.transaction(() => {
      const state = this.state(owner), event = state.health.find(item => item.id === id);
      if (!event) throw new ModuleError("事件不存在", 404);
      if (event.state !== action) { event.state = action; this.audit(state, owner, "health", action, id, reason); }
      return event;
    });
  }
  createChange(owner: string, input: ChangeInput) {
    return this.transaction(() => {
      const state = this.state(owner), normalized = { ...input, ...(input.cidr ? { cidr: normalizeCidr(input.cidr) } : {}) };
      const existing = state.changes.find(item => item.key === input.key);
      if (existing) {
        if (["type", "target", "cidr", "reason"].some(key => existing[key as keyof Change] !== normalized[key as keyof ChangeInput])) throw new ModuleError("请求标识已用于不同变更");
        return existing;
      }
      const module = input.type.endsWith("certificate") ? "certificates" : "waf";
      const resource = module === "certificates" ? state.certificates.find(item => item.id === input.target) : state.acls.find(item => item.id === input.target);
      if (!resource) throw new ModuleError("目标不存在", 404);
      if (module === "waf" && !input.cidr) throw new ModuleError("缺少 IPv4 CIDR", 422);
      const change: Change = { ...normalized, module, account: resource.account, version: resource.version, id: randomUUID(), status: "pending_approval", createdAt: new Date().toISOString() };
      state.changes.unshift(change); this.audit(state, owner, module, "create_plan", resource.id, input.reason); return change;
    });
  }
  transition(owner: string, id: string, action: "approve" | "reject" | "execute") {
    return this.transaction(() => {
      const state = this.state(owner), change = state.changes.find(item => item.id === id);
      if (!change) throw new ModuleError("变更不存在", 404);
      if (action === "execute" && change.status === "executed") return change;
      if (action === "approve" && change.status === "approved") return change;
      if (action === "reject" && change.status === "rejected") return change;
      if (action !== "execute") {
        if (change.status !== "pending_approval") throw new ModuleError("该变更不在待审批状态");
        change.status = action === "approve" ? "approved" : "rejected";
      } else {
        if (change.status !== "approved") throw new ModuleError("必须先人工审批，再模拟执行");
        if (change.module === "certificates") {
          const cert = state.certificates.find(item => item.id === change.target)!;
          if (cert.version !== change.version) throw new ModuleError("证书已变化，请重新生成计划");
          const expected = { renew_certificate: "issued", validate_certificate: "pending_validation", deploy_certificate: "ready_to_deploy" };
          const type = change.type as keyof typeof expected;
          if (cert.state !== expected[type]) throw new ModuleError("证书生命周期阶段不匹配");
          cert.state = type === "renew_certificate" ? "pending_validation" : type === "validate_certificate" ? "ready_to_deploy" : "issued";
          if (type === "deploy_certificate") { cert.expiresAt = new Date(Date.now() + 365 * 86_400_000).toISOString(); cert.deployments++; }
          cert.version++;
        } else {
          const acl = state.acls.find(item => item.id === change.target)!;
          if (acl.version !== change.version) throw new ModuleError("IP Set 已变化，请重新生成计划");
          if (change.type === "block_ip") {
            if (acl.blocks.includes(change.cidr!)) throw new ModuleError("该网段已在黑名单中"); acl.blocks.push(change.cidr!);
          } else {
            if (!acl.blocks.includes(change.cidr!)) throw new ModuleError("该网段不在黑名单中"); acl.blocks = acl.blocks.filter(cidr => cidr !== change.cidr);
          }
          acl.version++;
        }
        change.status = "executed";
      }
      this.audit(state, owner, change.module, action, change.id, change.reason); return change;
    });
  }
}
