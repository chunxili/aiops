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
export type RecipientRule = RuleInput & { id: string; owner: string; updatedAt: string };
type Alert = ReturnType<typeof alertDetail>;
export type SendRecord = {
  id: string; owner: string; alertId: string; key: string; account: string; severity: string;
  time: string; mode: "mock"; status: "simulated" | "skipped"; reason: string;
  recipients: string[]; matchedRuleIds: string[]; subject: string; body: string;
  trigger?: "automatic" | "manual";
};
export class NotificationConflict extends Error {}

// This sink only writes local records. It has no SMTP or external HTTP transport.
export class ReportNotifications {
  private readonly path: string;
  private readonly data: { rules: RecipientRule[]; records: SendRecord[] };
  constructor(path: string) {
    this.path = resolve(path);
    this.data = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : { rules: [], records: [] };
  }
  private save() {
    writeFileSync(this.path + ".tmp", JSON.stringify(this.data), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
  }
  rules(owner: string) { return this.data.rules.filter(rule => rule.owner === owner); }
  records(owner: string) { return this.data.records.filter(record => record.owner === owner); }
  put(owner: string, input: RuleInput, id?: string) {
    const existing = id ? this.rules(owner).find(rule => rule.id === id) : undefined;
    if (id && !existing) return undefined;
    const value = { ...recipientRuleSchema.parse(input), id: existing?.id ?? randomUUID(), owner, updatedAt: new Date().toISOString() };
    if (existing) Object.assign(existing, value); else this.data.rules.push(value);
    this.save(); return value;
  }
  remove(owner: string, id: string) {
    if (!this.rules(owner).some(rule => rule.id === id)) return false;
    this.data.rules = this.data.rules.filter(rule => rule.owner !== owner || rule.id !== id);
    this.save(); return true;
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
  send(owner: string, alert: Alert, key: string, previewHash: string, trigger: "automatic" | "manual" = "manual") {
    const existing = this.records(owner).find(record => record.key === key);
    if (existing) {
      if (existing.alertId !== alert.id) throw new NotificationConflict("同一请求标识不能用于不同告警");
      return { record: existing, duplicate: true };
    }
    const preview = this.preview(owner, alert);
    if (preview.previewHash !== previewHash) throw new NotificationConflict("收件规则或报告已变化，请重新预览");
    const record: SendRecord = {
      ...preview, id: randomUUID(), owner, alertId: alert.id, key, trigger, account: alert.account, severity: alert.severity,
      time: new Date().toISOString(), mode: "mock", status: preview.readiness === "ready" ? "simulated" : "skipped",
      reason: preview.readiness === "ready" ? "模拟投递完成，未发送真实邮件" : preview.readiness === "no_recipients" ? "无匹配且启用的收件规则，已跳过" : "尚无 RCA 报告，已跳过",
    };
    this.data.records.unshift(record);
    try { this.save(); } catch (error) { this.data.records = this.data.records.filter(item => item !== record); throw error; }
    return { record, duplicate: false };
  }
}
