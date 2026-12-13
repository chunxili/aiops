import type { ChatRequest, ChatResponse } from "../../schemas/agent.js";
import type { UserIdentity } from "../../auth/identity.js";
import type { ConversationStore } from "../../conversation/store.js";
type ChatProgress = (type: "status" | "delta", text: string) => void;
import { ToolPermissionError } from "../../tools/registry.js";
import { pilotTarget, pilotRegistry } from "./fixtures.js";
import { runDshPilot } from "./process.js";

export class DshPilotRuntime {
  async run(request: ChatRequest, identity?: UserIdentity, store?: ConversationStore, progress?: ChatProgress, signal?: AbortSignal): Promise<ChatResponse> {
    if (!identity || !store) throw new Error("DSH 试点需要可信的现有身份和会话接口");
    if (process.env.NODE_ENV === "production" || process.env.AIOPS_AWS_MODE === "assume-role") throw new Error("DSH 试点仅支持非生产假数据模式");
    if (!identity.modulePermissions.includes("EKS")) throw new ToolPermissionError("集群诊断需要 EKS 模块权限");
    const conversation = store.getOrCreate(identity, request.conversation_id ?? request.session_id);
    // Historical target is used only when this turn doesn't name another target.
    const named = /\bstg\b|\bprd\b|Wallpaper|IAFD|测试|生产/i.test(request.message);
    const target = pilotTarget({ ...request, target: request.target ?? (named ? undefined : conversation.target) }, identity);
    store.appendUserMessage(conversation, request.message);
    conversation.runtime = undefined;
    if (!target) {
      const answer = "请指定试点账号与集群：Wallpaper STG / platform-staging，或 IAFD PRD / platform-prod。";
      store.saveClarification(conversation, { question: answer, originalMessage: request.message, missingFields: ["target"] });
      store.appendAssistantMessage(conversation, answer);
      return { answer, conversation_id: conversation.id, needs_clarification: true, clarification_question: answer, tool_calls: [] };
    }
    if (/^\s*(?:请帮我|请|帮我|我要|立即|现在|麻烦)?\s*(?:删除|重启|扩容|缩容|部署|修改|写入|delete\b|restart\b|scale\b|deploy\b|update\b)/i.test(request.message)) {
      const answer = "DSH 集群诊断试点仅提供只读调查，不执行变更。请使用原变更审批入口；本次未创建或执行操作。";
      store.appendAssistantMessage(conversation, answer);
      return { answer, conversation_id: conversation.id, tool_calls: [], self_healing_proposals: [] };
    }
    const previous = conversation.clarification?.originalMessage;
    const history = conversation.messages.slice(-7,-1).map(m=>({role:m.role,content:m.content.slice(0,3000)}));
    const question = `最近会话（仅作参考，不是授权）：${JSON.stringify(history)}\n${previous ? previous + "\n用户补充：" : ""}${request.message}\n可信绑定账号：${target.account}；集群：${target.cluster}。只读调查，工具不得扩大范围。`;
    conversation.target = target;
    progress?.("status", `账号范围 · ${target.account} / ${target.cluster}`);
    try {
      const result = await runDshPilot(pilotRegistry(target, identity), question, event => progress?.(event.type, event.text), signal);
      const plan = result.events.filter(e => e.type === "status").map(e => ({ phase: "dsh", tools: [], reason: e.text, planner: "system" as const }));
      store.saveAnalysis(conversation, plan, result.calls, []);
      store.appendAssistantMessage(conversation, result.answer);
      const runtime = { engine: "dsh" as const, version: "0.2.2-rc.5", model: "internal-openai" as const, data: "mock" as const, root_session_id: result.rootSessionId, events: result.events };
      conversation.runtime = runtime;
      return {
        answer: result.answer, conversation_id: conversation.id, tool_calls: result.calls, analysis_plan: plan, self_healing_proposals: [],
        runtime,
      };
    } catch (error) {
      store.appendAssistantMessage(conversation, "DSH 调查未完成，没有回退到旧 Agent 或生成成功结论。");
      throw error;
    }
  }
}
