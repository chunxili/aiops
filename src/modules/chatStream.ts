import { once } from "node:events";
import type { Response } from "express";
import type { UserIdentity } from "../auth/identity.js";
import { ModuleError } from "./store.js";
import { PlatformChat, platformChatSchema } from "./chat.js";

export async function streamPlatformChat(res: Response, chat: PlatformChat, input: ReturnType<typeof platformChatSchema.parse>, identity: UserIdentity) {
  const controller = new AbortController();
  const closed = () => { if (!res.writableEnded) controller.abort(new Error("客户端已停止接收")); };
  res.on("close", closed);
  const timeout = setTimeout(() => controller.abort(new Error("分析超时，请重试")), 120_000); timeout.unref();
  res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-store, no-transform", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  const heartbeat = setInterval(() => { if (!controller.signal.aborted && !res.writableNeedDrain) res.write(": heartbeat\n\n"); }, 15_000); heartbeat.unref();
  try {
    await chat.chat(input, identity, { signal: controller.signal, onEvent: async event => {
      if (!res.write(`data: ${JSON.stringify(event)}\n\n`)) await once(res, "drain", { signal: controller.signal });
    } });
  } catch (error) {
    if (!res.destroyed) res.write(`data: ${JSON.stringify({ type: "error", status: error instanceof ModuleError ? error.status : 500, message: controller.signal.aborted ? "分析已停止或超时；未确认的变更不会执行。" : error instanceof ModuleError ? error.message : "分析失败，请重试；当前输出未完成。" })}\n\n`);
  } finally {
    clearTimeout(timeout); clearInterval(heartbeat); controller.abort(new Error("事件流已关闭")); res.off("close", closed); res.end();
  }
}
