import { internalModelUrl } from "../modelGovernance.js";
export type DshModelConfig = { baseUrl: string; model: string; apiKey?: string; timeoutMs: number };
export function dshModelConfig(): DshModelConfig {
  const base = process.env.DSH_MODEL_BASE_URL ?? process.env.LOCAL_MODEL_BASE_URL;
  const model = process.env.DSH_MODEL_NAME ?? process.env.LOCAL_MODEL_NAME;
  if (!base?.trim() || !model?.trim()) throw new Error("DSH 需要配置 DSH_MODEL_BASE_URL 与 DSH_MODEL_NAME（也兼容 LOCAL_MODEL_*）；不再使用固定响应或静默回退");
  const timeoutMs = Number(process.env.DSH_MODEL_TIMEOUT_MS ?? 30000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error("DSH_MODEL_TIMEOUT_MS 必须为 100 到 120000 毫秒");
  return { baseUrl: internalModelUrl(base.trim()), model: model.trim(), apiKey: process.env.DSH_MODEL_API_KEY ?? process.env.LOCAL_MODEL_API_KEY, timeoutMs };
}
