import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ChatContext } from "./chatContext.js";
import { ModuleError } from "./store.js";

export type SavedSession = { scope: string[]; message: string; context?: ChatContext; pending?: string };
type Turn = { id: string; input: string; question: string; status: "running" | "completed" | "interrupted" | "failed"; result: Record<string, any>; time: string };
type Conversation = { id: string; owner: string; title: string; projectId?: string; alertId?: string; session: SavedSession; turns: Turn[]; updatedAt: string };
type Project = { id: string; owner: string; title: string };
type State = { version: 1; projects: Project[]; conversations: Conversation[]; selections: Record<string, string>; deleted: { owner: string; id: string }[] };
export class WorkspaceStore {
  private data: State;
  private path: string;
  constructor(path = process.env.AGENT_WORKSPACE_DATA_FILE ?? ".agent-workspace.json") {
    this.path = resolve(path);
    this.data = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : { version: 1, projects: [], conversations: [], selections: {}, deleted: [] };
    if (this.data.version !== 1 || !Array.isArray(this.data.projects) || !Array.isArray(this.data.conversations) || !Array.isArray(this.data.deleted) || !this.data.selections) throw new Error("Invalid Agent workspace storage; original file was preserved.");
    if (this.data.conversations.some(chat => chat.turns.some(turn => turn.status === "running"))) this.update(() => {
      for (const chat of this.data.conversations) for (const turn of chat.turns) if (turn.status === "running") { turn.status = "interrupted"; turn.result = { ...turn.result, incomplete: true, streaming: false, answer: (turn.result.answer ?? "") + "\n服务已重启，此次分析未完成；可以继续追问。" }; }
    });
  }
  private update<T>(change: () => T): T {
    const before = structuredClone(this.data);
    try { const result = change(); writeFileSync(this.path + ".tmp", JSON.stringify(this.data), { mode: 0o600 }); renameSync(this.path + ".tmp", this.path); return structuredClone(result); }
    catch (error) { this.data = before; throw error; }
  }
  private chat(owner: string, id: string) {
    const chat = this.data.conversations.find(item => item.owner === owner && item.id === id);
    if (!chat) throw new ModuleError("会话不存在或不属于当前用户", 404);
    return chat;
  }
  ensure(owner: string, id: string, title: string) {
    const existing = this.data.conversations.find(item => item.owner === owner && item.id === id);
    if (existing) return structuredClone(existing);
    if (this.data.deleted.some(item => item.owner === owner && item.id === id)) throw new ModuleError("会话已删除，请新建会话", 404);
    return this.update(() => { const chat: Conversation = { id, owner, title: title.slice(0, 100), session: { scope: [], message: "" }, turns: [], updatedAt: new Date().toISOString() }; this.data.conversations.unshift(chat); return chat; });
  }
  session(owner: string, id: string) {
    const chat = this.chat(owner, id);
    return { ...structuredClone(chat.session), replay: new Map(chat.turns.filter(turn => turn.status === "completed").map(turn => [turn.id, { input: turn.input, result: structuredClone(turn.result) }])) };
  }
  start(owner: string, id: string, requestId: string, input: string, question: string) {
    return this.update(() => {
      const chat = this.chat(owner, id), previous = chat.turns.find(turn => turn.id === requestId);
      if (previous) throw new ModuleError(previous.input === input ? "此请求曾中断，请使用新请求编号继续追问" : "请求编号已用于不同问题", 409);
      if (chat.turns.length >= 1000) throw new ModuleError("当前会话已达演示存储上限，请新建会话", 409);
      if (!chat.turns.length && chat.title === "新对话") chat.title = question.slice(0, 100);
      chat.turns.push({ id: requestId, input, question, status: "running", result: { answer: "", tool_calls: [], trace: [], streaming: true }, time: new Date().toISOString() }); chat.updatedAt = new Date().toISOString();
    });
  }
  progress(owner: string, id: string, requestId: string, result: Record<string, any>) {
    this.update(() => { const turn = this.chat(owner, id).turns.find(item => item.id === requestId); if (turn?.status === "running") turn.result = structuredClone(result); });
  }
  finish(owner: string, id: string, requestId: string, session: SavedSession, result: Record<string, any>) {
    this.update(() => { const chat = this.chat(owner, id), turn = chat.turns.find(item => item.id === requestId)!; turn.status = "completed"; turn.result = structuredClone(result); chat.session = structuredClone(session); chat.updatedAt = new Date().toISOString(); });
  }
  interrupt(owner: string, id: string, requestId: string, result: Record<string, any>) {
    this.update(() => { const turn = this.chat(owner, id).turns.find(item => item.id === requestId); if (turn?.status === "running") { turn.status = "interrupted"; turn.result = { ...structuredClone(result), incomplete: true, streaming: false, answer: (result.answer ?? "") + "\n分析未完成；未确认的变更不会执行，可以继续追问。" }; } });
  }
  private publicChat(chat: Conversation) {
    return { id: chat.id, platformId: chat.id, title: chat.title, projectId: chat.projectId, project: this.data.projects.find(project => project.owner === chat.owner && project.id === chat.projectId)?.title, alertId: chat.alertId, context: chat.session.context, updatedAt: chat.updatedAt,
      messages: chat.turns.flatMap(turn => [{ role: "user", text: turn.question }, { role: "assistant", platform: { ...turn.result, streaming: false, incomplete: turn.status !== "completed" || turn.result.incomplete, ...(turn.status === "running" ? { answer: (turn.result.answer ?? "") + "\n分析仍在进行；刷新后可查看已保存进度。" } : {}) } as Record<string, any> }]), running: chat.turns.some(turn => turn.status === "running") };
  }
  view(owner: string) { return structuredClone({ projects: this.data.projects.filter(item => item.owner === owner), chats: this.data.conversations.filter(item => item.owner === owner).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(chat => this.publicChat(chat)), selectedId: Object.hasOwn(this.data.selections, owner) ? this.data.selections[owner] : undefined }); }
  get(owner: string, id: string) { return structuredClone(this.publicChat(this.chat(owner, id))); }
  project(owner: string, title: string) {
    const previous = this.data.projects.find(item => item.owner === owner && item.title === title);
    if (previous) return structuredClone(previous);
    return this.update(() => { const item = { owner, id: randomUUID(), title }; this.data.projects.push(item); return item; });
  }
  patch(owner: string, id: string, input: { title?: string; projectId?: string | null; alertId?: string }) {
    return this.update(() => {
      const chat = this.chat(owner, id);
      if (input.projectId && !this.data.projects.some(item => item.owner === owner && item.id === input.projectId)) throw new ModuleError("项目不存在或不属于当前用户", 404);
      if (input.title !== undefined) chat.title = input.title;
      if (input.projectId !== undefined) chat.projectId = input.projectId ?? undefined;
      if (input.alertId !== undefined) chat.alertId = input.alertId;
      chat.updatedAt = new Date().toISOString(); return this.publicChat(chat);
    });
  }
  select(owner: string, id?: string) { return this.update(() => { if (id) this.chat(owner, id); if (id) Object.defineProperty(this.data.selections, owner, { value: id, enumerable: true, configurable: true, writable: true }); else delete this.data.selections[owner]; }); }
  remove(owner: string, id: string) { this.update(() => { this.chat(owner, id); this.data.conversations = this.data.conversations.filter(item => item.owner !== owner || item.id !== id); this.data.deleted.push({ owner, id }); if (this.data.selections[owner] === id) delete this.data.selections[owner]; }); }
  changeProject(owner: string, id: string, title?: string) { this.update(() => { const project = this.data.projects.find(item => item.owner === owner && item.id === id); if (!project) throw new ModuleError("项目不存在或不属于当前用户", 404); if (title) project.title = title; else { this.data.projects = this.data.projects.filter(item => item !== project); for (const chat of this.data.conversations) if (chat.owner === owner && chat.projectId === id) chat.projectId = undefined; } }); }
}
