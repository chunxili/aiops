import { isIP } from "node:net";
import type { ModelClient } from "./modelAdapter.js";
import type { ChatRequest, ToolCall } from "../schemas/agent.js";
import type { ToolRegistry } from "../tools/registry.js";

export function internalModelUrl(value: string) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const privateIp = isIP(host) === 4 && (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host));
  const allowed = (process.env.INTERNAL_MODEL_ALLOWED_HOSTS ?? "localhost,127.0.0.1,::1").split(",").map(s => s.trim().toLowerCase());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (!privateIp && !allowed.includes(host.toLowerCase()))) throw new Error("模型地址不在内部服务白名单，禁止调用外部模型");
  return url.toString().replace(/\/$/, "");
}
export type ModelMetric = { stage: "routing" | "planning" | "summary"; status: "completed" | "failed" | "cancelled"; queueMs: number; durationMs: number; error?: string };
let active = 0;
const queue: { start: () => void; cancel: () => void }[] = [];
const positive = (value: string | undefined, fallback: number, max: number) => Math.max(1, Math.min(max, Number(value) || fallback));
async function acquire(signal: AbortSignal) {
  signal.throwIfAborted();
  const limit = positive(process.env.INTERNAL_MODEL_CONCURRENCY, 2, 16);
  if (active < limit) { active++; return release; }
  if (queue.length >= positive(process.env.INTERNAL_MODEL_QUEUE, 16, 100)) throw new Error("内部模型排队已满，请稍后重试");
  return new Promise<() => void>((resolve, reject) => {
    const entry = { start: () => { signal.removeEventListener("abort", entry.cancel); resolve(release); }, cancel: () => { const i = queue.indexOf(entry); if (i >= 0) queue.splice(i, 1); reject(new Error("模型等待取消或超时")); } };
    signal.addEventListener("abort", entry.cancel, { once: true }); queue.push(entry);
  });
}
function release() { const entry = queue.shift(); if (entry) entry.start(); else active--; }
export function modelCapacity() { return { active, queued: queue.length, gpuMs: null, tokens: null, cost: null, note: "未接推理服务遥测的 GPU、Token 和成本保持未知，不估造" }; }

export class GovernedModel implements ModelClient {
  readonly metrics: ModelMetric[] = [];
  constructor(private readonly inner: ModelClient) {}
  async classify(message: string, signal?: AbortSignal) { return this.inner.classify ? this.invoke("routing", bound => this.inner.classify!(message, bound), signal) : "normal"; }
  private async invoke<T>(stage: ModelMetric["stage"], work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(positive(process.env.INTERNAL_MODEL_TIMEOUT_MS, 30000, 120000));
    const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const queuedAt = performance.now(); let start = queuedAt, unlock: (() => void) | undefined;
    try {
      unlock = await acquire(bounded); start = performance.now();
      const result = await work(bounded);
      bounded.throwIfAborted();
      this.metrics.push({ stage, status: "completed", queueMs: start - queuedAt, durationMs: performance.now() - start }); return result;
    } catch (error) {
      this.metrics.push({ stage, status: signal?.aborted ? "cancelled" : "failed", queueMs: start - queuedAt, durationMs: performance.now() - start, error: bounded.aborted ? "timeout_or_cancelled" : "model_request_failed" }); throw error;
    } finally { unlock?.(); }
  }
  async planTools(message: string, registry: ToolRegistry, signal?: AbortSignal) {
    if (!this.inner.planTools) throw new Error("内部模型未提供工具规划能力");
    return this.invoke("planning", bound => this.inner.planTools!(message, registry, bound), signal);
  }
  async complete(request: ChatRequest, registry: ToolRegistry, evidence?: ToolCall[], signal?: AbortSignal) {
    return this.invoke("summary", bound => this.inner.complete(request, registry, evidence, bound), signal);
  }
  async *streamComplete(request: ChatRequest, registry: ToolRegistry, evidence: ToolCall[], signal?: AbortSignal) {
    // Hold the concurrency permit through the complete streaming lifecycle.
    const bound = signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000);
    const queuedAt = performance.now(); let start = queuedAt, unlock: (() => void) | undefined;
    try {
      unlock = await acquire(bound); start = performance.now();
      if (!this.inner.streamComplete) { yield await this.inner.complete(request, registry, evidence, bound); }
      else for await (const chunk of this.inner.streamComplete(request, registry, evidence, bound)) { bound.throwIfAborted(); yield chunk; }
      this.metrics.push({ stage: "summary", status: "completed", queueMs: start - queuedAt, durationMs: performance.now() - start });
    } catch(error) { this.metrics.push({ stage: "summary", status: "failed", queueMs: start - queuedAt, durationMs: performance.now() - start, error: "stream_failed" }); throw error; }
    finally { unlock?.(); }
  }
}
