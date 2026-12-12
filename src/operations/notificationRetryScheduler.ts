import { alertDetail } from "./alertContext.js";
import { NotificationConflict, type ReportNotifications } from "./reportNotifications.js";
import type { OperationsService } from "./service.js";

// Single-process mock scheduler. Durable records + deterministic keys recover missed ticks.
export class NotificationRetryScheduler {
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly service: OperationsService, private readonly notifications: ReportNotifications) {}
  tick(now = Date.now()) {
    const latest = new Map<string, (ReturnType<ReportNotifications["allRecords"]>)[number]>();
    for (const record of this.notifications.allRecords()) {
      const id = JSON.stringify([record.owner, record.alertId]); if (!latest.has(id)) latest.set(id, record);
    }
    for (const record of latest.values()) {
      const run = this.service.get(record.owner, record.alertId);
      if (!run || run.source !== "alert" || run.status !== "completed") continue;
      let current = record;
      let progress = this.notifications.progress(record.owner, record.alertId, now);
      try {
        const superseded = this.service.latestAlerts(record.owner).some(latest => (latest.incidentId ?? latest.id) === (run.incidentId ?? run.id) && latest.id !== run.id);
        if (run.alertState?.status === "resolved" || superseded) {
          current = this.notifications.cancel(record.owner, record.alertId, superseded ? "已有新调查报告，旧报告自动重试已停止" : "告警已人工标记恢复，自动重试已停止")!;
          progress = this.notifications.progress(record.owner, record.alertId, now);
        }
        if (progress.due) {
          try {
            current = this.notifications.retry(record.owner, alertDetail(run), record.id,
              `auto-retry:${record.alertId}:${progress.used + 1}`, "auto_retry")!.record;
          } catch (error) {
            if (!(error instanceof NotificationConflict)) throw error;
            current = this.notifications.blockRetry(record.owner, record.alertId, "自动重试已停止，规则或报告变化，需要人工预览后补发")!;
          }
          progress = this.notifications.progress(record.owner, record.alertId, now);
        }
        const manual = progress.state === "exhausted" || progress.state === "manual_required";
        this.service.updateNotification(record.owner, record.alertId, {
          status: manual ? "manual_required" : current.duplicateOf ? "simulated" : current.status,
          recordId: current.duplicateOf ?? current.id, updatedAt: current.time,
          reason: progress.state === "exhausted" ? `自动重试已用尽 ${progress.used}/${progress.maxRetries} 次，需要人工处理；可预览后手动补发` : current.reason,
        });
      } catch { /* Storage errors leave the durable attempt/key available for the next tick. */ }
    }
  }
  start() {
    if (this.timer) return;
    this.tick(); this.timer = setInterval(() => this.tick(), 500); this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
