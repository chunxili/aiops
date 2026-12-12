import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { alertDetail } from "./alertContext.js";

export const recipientRuleSchema = z.object({
  name: z.string().trim().min(1).max(100),
  account: z.enum(["*", "wallpaper-prd", "wallpaper-stg"]),
  severity: z.enum(["*", "critical", "warning"]),
  recipients: z.array(z.string().trim().email().max(254).transform(value => value.toLowerCase())).min(1).max(20)
    .transform(values => [...new Set(values)]),
  enabled: z.boolean(),
}).strict();
type RuleInput = z.infer<typeof recipientRuleSchema>;
export const retryPolicySchema = z.object({ enabled: z.boolean(), intervalSeconds: z.number().int().min(1).max(3600), maxRetries: z.number().int().min(0).max(10) }).strict();
export type RetryPolicy = z.infer<typeof retryPolicySchema>;
export type RecipientRule = RuleInput & { id: string; owner: string; updatedAt: string };
type Alert = ReturnType<typeof alertDetail>;
export type SendRecord = {
  id: string; owner: string; alertId: string; key: string; account: string; severity: string;
  time: string; mode: "mock"; status: "simulated" | "skipped" | "failed"; reason: string;
  recipients: string[]; matchedRuleIds: string[]; subject: string; body: string;
  trigger?: "automatic" | "manual" | "retry" | "auto_retry" | "cancelled";
  parentId?: string; attempt?: number; duplicateOf?: string; previewHash?: string;
  requiresManual?: boolean;
  cancelled?: boolean;
};
export class NotificationConflict extends Error {}

// This sink only writes local records. It has no SMTP or external HTTP transport.
export class ReportNotifications {
  private readonly path: string;
  private data: { rules: RecipientRule[]; records: SendRecord[]; simulation?: Record<string, "success" | "fail_once" | "always_fail">; retryPolicies?: Record<string, RetryPolicy> };
  constructor(path: string) {
    this.path = resolve(path);
    this.data = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : { rules: [], records: [] };
  }
  private save() {
    writeFileSync(this.path + ".tmp", JSON.stringify(this.data), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
  }
  private mutate<T>(change: () => T): T {
    const previous = structuredClone(this.data);
    try { const result = change(); this.save(); return result; }
    catch (error) { this.data = previous; throw error; }
  }
  private setOwner<T>(table: Record<string, T>, owner: string, value: T) {
    Object.defineProperty(table, owner, { value, enumerable: true, configurable: true, writable: true });
  }
  rules(owner: string) { return this.data.rules.filter(rule => rule.owner === owner); }
  records(owner: string) { return this.data.records.filter(record => record.owner === owner); }
  allRecords() { return this.data.records; }
  retryPolicy(owner: string): RetryPolicy { return this.data.retryPolicies && Object.hasOwn(this.data.retryPolicies, owner) ? this.data.retryPolicies[owner] : { enabled: true, intervalSeconds: 30, maxRetries: 3 }; }
  setRetryPolicy(owner: string, value: RetryPolicy) {
    const policy = retryPolicySchema.parse(value);
    return this.mutate(() => { this.setOwner(this.data.retryPolicies ??= {}, owner, policy); return policy; });
  }
  progress(owner: string, alertId: string, now = Date.now()) {
    const records = this.records(owner).filter(record => record.alertId === alertId);
    const last = records[0], policy = this.retryPolicy(owner);
    const used = records.filter(record => record.trigger === "auto_retry").length;
    const state = !last ? "idle" : last.cancelled ? "cancelled" : last.requiresManual ? "manual_required" : last.status === "simulated" || last.duplicateOf ? "succeeded" :
      last.status === "skipped" ? "skipped" : !policy.enabled ? "paused" : used >= policy.maxRetries ? "exhausted" : "waiting";
    const nextAt = state === "waiting" ? new Date(Date.parse(last.time) + policy.intervalSeconds * 1000).toISOString() : null;
    return { state, used, ...policy, nextAt, due: nextAt !== null && Date.parse(nextAt) <= now, lastRecordId: last?.id };
  }
  blockRetry(owner: string, alertId: string, reason: string) {
    const parent = this.records(owner).find(record => record.alertId === alertId);
    if (!parent) return;
    const record: SendRecord = { ...parent, id: randomUUID(), key: "blocked:" + parent.id, parentId: parent.id,
      trigger: "auto_retry", status: "skipped", requiresManual: true, reason, time: new Date().toISOString(), attempt: (parent.attempt ?? 1) + 1 };
    this.data.records.unshift(record);
    try { this.save(); } catch (error) { this.data.records = this.data.records.filter(item => item !== record); throw error; }
    return record;
  }
  cancel(owner: string, alertId: string, reason: string) {
    const parent = this.records(owner).find(record => record.alertId === alertId);
    if (!parent || parent.status !== "failed") return parent;
    const record: SendRecord = { ...parent, id: randomUUID(), key: "cancelled:" + parent.id, parentId: parent.id,
      trigger: "cancelled", status: "skipped", requiresManual: false, cancelled: true, reason, time: new Date().toISOString() };
    return this.mutate(() => { this.data.records.unshift(record); return record; });
  }
  simulation(owner: string) { return this.data.simulation && Object.hasOwn(this.data.simulation, owner) ? this.data.simulation[owner] : "success"; }
  setSimulation(owner: string, mode: "success" | "fail_once" | "always_fail") {
    return this.mutate(() => { this.setOwner(this.data.simulation ??= {}, owner, mode); return mode; });
  }
  put(owner: string, input: RuleInput, id?: string) {
    const existing = id ? this.rules(owner).find(rule => rule.id === id) : undefined;
    if (id && !existing) return undefined;
    const value = { ...recipientRuleSchema.parse(input), id: existing?.id ?? randomUUID(), owner, updatedAt: new Date().toISOString() };
    return this.mutate(() => { if (existing) Object.assign(existing, value); else this.data.rules.push(value); return value; });
  }
  remove(owner: string, id: string) {
    if (!this.rules(owner).some(rule => rule.id === id)) return false;
    return this.mutate(() => { this.data.rules = this.data.rules.filter(rule => rule.owner !== owner || rule.id !== id); return true; });
  }
  preview(owner: string, alert: Alert) {
    const matched = this.rules(owner).filter(rule => rule.enabled && (rule.account === "*" || rule.account === alert.account) &&
      (rule.severity === "*" || rule.severity === alert.severity));
    const recipients = [...new Set(matched.flatMap(rule => rule.recipients))].sort();
    const subject = `[模拟 RCA][${alert.account}][${alert.severity}] ${alert.title}`;
    const report = alert.report;
    const body = [
      "仅模拟发送，未投递邮件。历史调查报告不代表实时状态；假设不等于已确认根因。",
      `告警：${alert.title}\n账号：${alert.account}\n级别：${alert.severity}\n调查时间：${alert.startedAt}\nRCA：${alert.rcaStatus}`,
      "根因假设：", ...(report?.hypotheses.map(h => h.explanation + " [" + h.evidenceIds.join(", ") + "]\n限制：" + h.limitations.join("；")) ?? []),
      "证据：", ...(report?.facts.map(f => `[${f.id}] ${f.scope} / ${f.tool} / ${f.collectedAt} / ${f.observation}`) ?? []),
      "发布与故障时间线：", ...alert.timeline.map(e => `${e.time} ${e.title} ${e.detail}`),
      "缺失证据与下一步：", ...(report?.missingEvidence ?? []), ...(report?.nextSteps ?? []),
    ].join("\n");
    const readiness = !report ? "report_unavailable" : !recipients.length ? "no_recipients" : "ready";
    const content = { readiness, recipients, matchedRuleIds: matched.map(rule => rule.id), subject, body };
    return { mode: "mock", ...content, previewHash: createHash("sha256").update(JSON.stringify(content)).digest("hex") };
  }
  automatic(owner: string, alert: Alert) {
    const preview = this.preview(owner, alert);
    const sent = this.records(owner).find(record => record.alertId === alert.id && record.status === "simulated" &&
      record.body === preview.body && JSON.stringify([...record.recipients].sort()) === JSON.stringify(preview.recipients));
    if (sent) return { ...sent, reason: "该报告已有相同收件人的模拟发送记录，自动触发已去重" };
    return this.send(owner, alert, "auto:" + alert.id, preview.previewHash, "automatic").record;
  }
  retry(owner: string, alert: Alert, recordId: string, key: string, trigger: "retry" | "auto_retry" = "retry") {
    const parent = this.records(owner).find(record => record.id === recordId && record.alertId === alert.id);
    if (!parent) return undefined;
    if (parent.status !== "failed") throw new NotificationConflict("仅失败记录可以重试；跳过记录请重新预览后补发");
    return this.send(owner, alert, key, parent.previewHash ?? "", trigger, parent.id);
  }
  send(owner: string, alert: Alert, key: string, previewHash: string, trigger: "automatic" | "manual" | "retry" | "auto_retry" = "manual", parentId?: string) {
    const existing = this.records(owner).find(record => record.key === key);
    if (existing) {
      if (existing.alertId !== alert.id || existing.parentId !== parentId) throw new NotificationConflict("同一请求标识不能用于不同告警或重试");
      return { record: existing, duplicate: true };
    }
    const preview = this.preview(owner, alert);
    if (preview.previewHash !== previewHash) throw new NotificationConflict("收件规则或报告已变化，请重新预览");
    const sent = this.records(owner).find(record => record.alertId === alert.id && record.status === "simulated" && record.body === preview.body &&
      JSON.stringify([...record.recipients].sort()) === JSON.stringify(preview.recipients));
    const simulation = this.simulation(owner);
    const fails = preview.readiness === "ready" && !sent && simulation !== "success";
    const record: SendRecord = {
      ...preview, id: randomUUID(), owner, alertId: alert.id, key, trigger, account: alert.account, severity: alert.severity,
      parentId, attempt: this.records(owner).filter(item => item.alertId === alert.id).reduce((max, item) => Math.max(max, item.attempt ?? 1), 0) + 1, duplicateOf: sent?.id,
      time: new Date().toISOString(), mode: "mock", status: sent ? "skipped" : fails ? "failed" : preview.readiness === "ready" ? "simulated" : "skipped",
      reason: sent ? "相同报告已发送给相同收件人，本次请求去重跳过" : fails ? "模拟投递器暂时不可用，未投递，可重试或预览后手动补发" : preview.readiness === "ready" ? "模拟投递完成，未发送真实邮件" : preview.readiness === "no_recipients" ? "无匹配且启用的收件规则，已跳过" : "尚无 RCA 报告，已跳过",
    };
    if (fails && simulation === "fail_once") this.setOwner(this.data.simulation ??= {}, owner, "success");
    this.data.records.unshift(record);
    try { this.save(); } catch (error) {
      this.data.records = this.data.records.filter(item => item !== record);
      this.setOwner(this.data.simulation ??= {}, owner, simulation); throw error;
    }
    return { record, duplicate: false };
  }
}
