import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ChatContext } from "./chatContext.js";
import { ModuleError } from "./store.js";
import { workspaceDatabase, workspaceTransaction } from "./workspaceDatabase.js";

export type SavedSession = { scope: string[]; message: string; context?: ChatContext; pending?: string };
export type Turn = { id: string; input: string; question: string; status: "running" | "completed" | "interrupted" | "failed"; result: Record<string, any>; time: string };
export type Conversation = { id: string; owner: string; title: string; projectId?: string; alertId?: string; session: SavedSession; turns: Turn[]; updatedAt: string };
export type Project = { id: string; owner: string; title: string };
export class WorkspaceStore {
  readonly database = workspaceDatabase();
  readonly ready = this.database.ready;
  private worker = randomUUID();
  private tx<T>(owner: string, work: (client: PoolClient) => Promise<T>) { return workspaceTransaction(owner, work, this.database); }
  private async lock(client: PoolClient, owner: string, id: string) { await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([owner,id])]); }
  private async recover(client: PoolClient, owner: string) {
    await client.query("UPDATE workspace_turns SET status='interrupted', result=result || jsonb_build_object('incomplete',true,'streaming',false,'answer',COALESCE(result->>'answer','') || $2) WHERE owner=$1 AND status='running' AND lease_until < now()", [owner, "\n执行租约已过期，此次分析未完成；可以继续追问。"]);
  }
  private async load(client: PoolClient, owner: string, id: string, lock = false): Promise<Conversation> {
    const row = (await client.query("SELECT * FROM workspace_conversations WHERE owner=$1 AND id=$2" + (lock ? " FOR UPDATE" : ""), [owner,id])).rows[0];
    if (!row) throw new ModuleError("会话不存在或不属于当前用户",404);
    const turns = (await client.query("SELECT * FROM workspace_turns WHERE owner=$1 AND conversation_id=$2 ORDER BY position", [owner,id])).rows;
    return { id:row.id, owner:row.owner, title:row.title, projectId:row.project_id ?? undefined, alertId:row.alert_id ?? undefined, session:row.session,
      updatedAt:new Date(row.updated_at).toISOString(), turns:turns.map(turn => ({ id:turn.request_id,input:turn.input,question:turn.question,status:turn.status,result:turn.result,time:new Date(turn.created_at).toISOString() })) };
  }
  private publicChat(chat: Conversation, projects: Project[]) {
    return { id:chat.id, platformId:chat.id,title:chat.title,projectId:chat.projectId,project:projects.find(project => project.id===chat.projectId)?.title,
      alertId:chat.alertId,context:chat.session.context,updatedAt:chat.updatedAt,
      messages:chat.turns.flatMap(turn => [{role:"user",text:turn.question},{role:"assistant",platform:{...turn.result,streaming:false,incomplete:turn.status!=="completed" || turn.result.incomplete,...(turn.status==="running"?{answer:(turn.result.answer??"")+"\n分析仍在进行；刷新后可查看已保存进度。"}:{})} as Record<string,any>}]),
      running:chat.turns.some(turn => turn.status==="running") };
  }
  async ensure(owner: string,id: string,title: string) {
    return this.tx(owner,async client => {
      await this.lock(client,owner,id);
      if ((await client.query("SELECT 1 FROM workspace_deleted WHERE owner=$1 AND id=$2",[owner,id])).rowCount) throw new ModuleError("会话已删除，请新建会话",404);
      await client.query("INSERT INTO workspace_conversations(owner,id,title) VALUES($1,$2,$3) ON CONFLICT(owner,id) DO NOTHING",[owner,id,title.slice(0,100)]);
    });
  }
  async create(owner:string,input:{id:string;title:string;projectId?:string;alertId?:string}) {
    return this.tx(owner,async client=>{
      await this.lock(client,owner,input.id);
      if((await client.query("SELECT 1 FROM workspace_deleted WHERE owner=$1 AND id=$2",[owner,input.id])).rowCount) throw new ModuleError("会话已删除，请新建会话",404);
      if(input.projectId && !(await client.query("SELECT 1 FROM workspace_projects WHERE owner=$1 AND id=$2 FOR KEY SHARE",[owner,input.projectId])).rowCount) throw new ModuleError("项目不存在或不属于当前用户",404);
      await client.query("INSERT INTO workspace_conversations(owner,id,title,project_id,alert_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner,id) DO NOTHING",[owner,input.id,input.title,input.projectId,input.alertId]);
    });
  }
  async session(owner: string,id: string) {
    return this.tx(owner,async client => { await this.recover(client,owner); const chat=await this.load(client,owner,id); return {...chat.session,replay:new Map(chat.turns.filter(turn=>turn.status==="completed").map(turn=>[turn.id,{input:turn.input,result:turn.result}]))}; });
  }
  async start(owner: string,id: string,requestId: string,input: string,question: string) {
    return this.tx(owner,async client => {
      const chat=await this.load(client,owner,id,true); await this.recover(client,owner);
      const previous=chat.turns.find(turn=>turn.id===requestId);
      if(previous) throw new ModuleError(previous.input===input?"此请求已存在，请重放已完成结果或使用新请求编号":"请求编号已用于不同问题",409);
      if((await client.query("SELECT 1 FROM workspace_turns WHERE owner=$1 AND conversation_id=$2 AND status='running'",[owner,id])).rowCount) throw new ModuleError("当前会话正在处理，请稍后重试",409);
      if(chat.turns.length>=1000) throw new ModuleError("当前会话已达演示存储上限，请新建会话",409);
      await client.query("INSERT INTO workspace_turns(owner,conversation_id,request_id,input,question,status,result,worker_id,lease_until) VALUES($1,$2,$3,$4,$5,'running',$6,$7,now()+interval '30 seconds')",[owner,id,requestId,input,question,{answer:"",tool_calls:[],trace:[],streaming:true},this.worker]);
      await client.query("UPDATE workspace_conversations SET title=CASE WHEN title='新对话' AND $3 THEN $4 ELSE title END,updated_at=now() WHERE owner=$1 AND id=$2",[owner,id,chat.turns.length===0,question.slice(0,100)]);
      return chat.session;
    });
  }
  async heartbeat(owner:string,id:string,requestId:string) {
    return this.tx(owner,async client=>{
      if(!(await client.query("UPDATE workspace_turns SET lease_until=now()+interval '30 seconds' WHERE owner=$1 AND conversation_id=$2 AND request_id=$3 AND worker_id=$4 AND status='running' AND lease_until>now()",[owner,id,requestId,this.worker])).rowCount) throw new ModuleError("执行租约已失效，请重新发起查询",409);
    });
  }
  async progress(owner:string,id:string,requestId:string,result:Record<string,any>) {
    return this.tx(owner,async client=>{
      if(!(await client.query("UPDATE workspace_turns SET result=$5,lease_until=now()+interval '30 seconds' WHERE owner=$1 AND conversation_id=$2 AND request_id=$3 AND worker_id=$4 AND status='running' AND lease_until>now()",[owner,id,requestId,this.worker,result])).rowCount) throw new ModuleError("分析已中断或执行租约已失效",409);
    });
  }
  async finish(owner:string,id:string,requestId:string,session:SavedSession,result:Record<string,any>) {
    return this.tx(owner,async client=>{
      await this.load(client,owner,id,true);
      if(!(await client.query("UPDATE workspace_turns SET status='completed',result=$5,lease_until=NULL WHERE owner=$1 AND conversation_id=$2 AND request_id=$3 AND worker_id=$4 AND status='running' AND lease_until>now()",[owner,id,requestId,this.worker,result])).rowCount) throw new ModuleError("执行租约已失效，不能提交成功结果",409);
      await client.query("UPDATE workspace_conversations SET session=$3,updated_at=now() WHERE owner=$1 AND id=$2",[owner,id,session]);
    });
  }
  async interrupt(owner:string,id:string,requestId:string,result:Record<string,any>) {
    return this.tx(owner,async client=>{ await client.query("UPDATE workspace_turns SET status='interrupted',result=$5,lease_until=NULL WHERE owner=$1 AND conversation_id=$2 AND request_id=$3 AND worker_id=$4 AND status='running'",[owner,id,requestId,this.worker,{...result,incomplete:true,streaming:false,answer:(result.answer??"")+"\n分析未完成；未确认的变更不会执行，可以继续追问。"}]); });
  }
  async view(owner:string) {
    return this.tx(owner,async client=>{
      await this.recover(client,owner);
      const projects=(await client.query("SELECT * FROM workspace_projects WHERE owner=$1 ORDER BY title",[owner])).rows as Project[];
      const ids=(await client.query("SELECT id FROM workspace_conversations WHERE owner=$1 ORDER BY updated_at DESC",[owner])).rows;
      const chats=[]; for(const row of ids) chats.push(this.publicChat(await this.load(client,owner,row.id),projects));
      const selected=(await client.query("SELECT selected_id FROM workspace_preferences WHERE owner=$1",[owner])).rows[0];
      return {projects,chats,selectedId:selected?.selected_id??undefined};
    });
  }
  async get(owner:string,id:string) {
    return this.tx(owner,async client=>{ await this.recover(client,owner); const chat=await this.load(client,owner,id); const projects=(await client.query("SELECT * FROM workspace_projects WHERE owner=$1",[owner])).rows as Project[]; return this.publicChat(chat,projects); });
  }
  async project(owner:string,title:string) {
    return this.tx(owner,async client=>(await client.query("INSERT INTO workspace_projects(owner,id,title) VALUES($1,$2,$3) ON CONFLICT(owner,title) DO UPDATE SET title=EXCLUDED.title RETURNING *",[owner,randomUUID(),title])).rows[0] as Project);
  }
  async patch(owner:string,id:string,input:{title?:string;projectId?:string|null;alertId?:string}) {
    return this.tx(owner,async client=>{
      const chat=await this.load(client,owner,id,true);
      if(input.projectId && !(await client.query("SELECT 1 FROM workspace_projects WHERE owner=$1 AND id=$2 FOR KEY SHARE",[owner,input.projectId])).rowCount) throw new ModuleError("项目不存在或不属于当前用户",404);
      await client.query("UPDATE workspace_conversations SET title=$3,project_id=$4,alert_id=$5,updated_at=now() WHERE owner=$1 AND id=$2",[owner,id,input.title??chat.title,input.projectId===undefined?chat.projectId:input.projectId,input.alertId??chat.alertId]);
    });
  }
  async select(owner:string,id?:string) {
    return this.tx(owner,async client=>{ if(id) await this.load(client,owner,id); await client.query("INSERT INTO workspace_preferences(owner,selected_id) VALUES($1,$2) ON CONFLICT(owner) DO UPDATE SET selected_id=EXCLUDED.selected_id",[owner,id??null]); });
  }
  async remove(owner:string,id:string) {
    return this.tx(owner,async client=>{
      await this.lock(client,owner,id); await this.load(client,owner,id,true); await this.recover(client,owner);
      if((await client.query("SELECT 1 FROM workspace_turns WHERE owner=$1 AND conversation_id=$2 AND status='running'",[owner,id])).rowCount) throw new ModuleError("会话仍在分析中，请先停止生成",409);
      await client.query("UPDATE workspace_preferences SET selected_id=NULL WHERE owner=$1 AND selected_id=$2",[owner,id]);
      await client.query("INSERT INTO workspace_deleted(owner,id) VALUES($1,$2) ON CONFLICT DO NOTHING",[owner,id]);
      await client.query("DELETE FROM workspace_conversations WHERE owner=$1 AND id=$2",[owner,id]);
    });
  }
  async changeProject(owner:string,id:string,title?:string) {
    return this.tx(owner,async client=>{
      if(!(await client.query("SELECT 1 FROM workspace_projects WHERE owner=$1 AND id=$2 FOR UPDATE",[owner,id])).rowCount) throw new ModuleError("项目不存在或不属于当前用户",404);
      if(title) await client.query("UPDATE workspace_projects SET title=$3 WHERE owner=$1 AND id=$2",[owner,id,title]);
      else { await client.query("UPDATE workspace_conversations SET project_id=NULL WHERE owner=$1 AND project_id=$2",[owner,id]); await client.query("DELETE FROM workspace_projects WHERE owner=$1 AND id=$2",[owner,id]); }
    });
  }
}
