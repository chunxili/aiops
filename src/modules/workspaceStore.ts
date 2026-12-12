import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ChatContext } from "./chatContext.js";
import { ModuleError } from "./store.js";
import { workspaceDatabase, workspaceTransaction } from "./workspaceDatabase.js";
import { historyQuery, cursorScope, decodeCursor, encodeCursor, type HistoryQuery } from "./workspacePagination.js";

export type SavedSession = { scope: string[]; message: string; context?: ChatContext; pending?: string };
export type Turn = { id: string; input: string; question: string; status: "running" | "completed" | "interrupted" | "failed"; result: Record<string, any>; time: string; position?:string };
export type Conversation = { id: string; owner: string; title: string; projectId?: string; alertId?: string; session: SavedSession; turns: Turn[]; updatedAt: string };
export type Project = { id: string; owner: string; title: string };
export class WorkspaceStore {
  async saveEvaluation(owner: string, report: unknown) { return this.tx(owner, async client => { await client.query("INSERT INTO workspace_evaluations(owner,report) VALUES($1,$2) ON CONFLICT(owner) DO UPDATE SET report=EXCLUDED.report,updated_at=now()", [owner,JSON.stringify(report)]); }); }
  async evaluation(owner: string) { return this.tx(owner, async client => (await client.query("SELECT report,updated_at FROM workspace_evaluations WHERE owner=$1",[owner])).rows[0] ?? null); }
  async feedback(owner: string, id: string, request: string, value: string, reason?: string) {
    return this.tx(owner,async client => {
      await this.load(client,owner,id);
      if (!(await client.query("UPDATE workspace_turns SET result=jsonb_set(result,'{feedback}',$4::jsonb) WHERE owner=$1 AND conversation_id=$2 AND request_id=$3 AND status='completed'",[owner,id,request,JSON.stringify({ value,reason,time:new Date().toISOString() })])).rowCount) throw new ModuleError("回复不存在或尚未完成",404);
    });
  }
  async governance(owner: string) {
    return this.tx(owner,async client => (await client.query(`SELECT count(*)::int AS turns,
      count(*) FILTER(WHERE status='completed')::int AS completed,
      count(*) FILTER(WHERE status='interrupted')::int AS interrupted,
      count(*) FILTER(WHERE result->'feedback'->>'value'='helpful')::int AS helpful,
      count(*) FILTER(WHERE result->'feedback'->>'value'='unhelpful')::int AS unhelpful,
      count(*) FILTER(WHERE jsonb_array_length(COALESCE(result->'modelMetrics','[]'::jsonb))>0)::int AS model_turns
      FROM workspace_turns WHERE owner=$1`,[owner])).rows[0]);
  }
  async modelMetrics(owner: string) {
    return this.tx(owner,async client => (await client.query(`SELECT metric->>'stage' AS stage,metric->>'status' AS status,count(*)::int AS calls,
      sum((metric->>'queueMs')::double precision) AS queue_ms,sum((metric->>'durationMs')::double precision) AS duration_ms
      FROM workspace_turns CROSS JOIN LATERAL jsonb_array_elements(COALESCE(result->'modelMetrics','[]'::jsonb)) AS metric
      WHERE owner=$1 GROUP BY metric->>'stage',metric->>'status'`,[owner])).rows);
  }
  readonly database = workspaceDatabase();
  readonly ready = this.database.ready;
  private worker = randomUUID();
  private tx<T>(owner: string, work: (client: PoolClient) => Promise<T>) { return workspaceTransaction(owner, work, this.database); }
  private async lock(client: PoolClient, owner: string, id: string) { await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([owner,id])]); }
  private async recover(client: PoolClient, owner: string) {
    await client.query("UPDATE workspace_turns SET status='interrupted', result=result || jsonb_build_object('incomplete',true,'streaming',false,'answer',COALESCE(result->>'answer','') || $2) WHERE owner=$1 AND status='running' AND lease_until < now()", [owner, "\n执行租约已过期，此次分析未完成；可以继续追问。"]);
  }
  private async load(client: PoolClient, owner: string, id: string, lock = false, history?:{limit:number;before?:string}): Promise<Conversation> {
    const row = (await client.query("SELECT * FROM workspace_conversations WHERE owner=$1 AND id=$2" + (lock ? " FOR UPDATE" : ""), [owner,id])).rows[0];
    if (!row) throw new ModuleError("会话不存在或不属于当前用户",404);
    const turns = history ? (await client.query("SELECT request_id,input,question,status,result,created_at,position FROM workspace_turns WHERE owner=$1 AND conversation_id=$2 AND ($3::bigint IS NULL OR position<$3) ORDER BY position DESC LIMIT $4", [owner,id,history.before??null,history.limit])).rows : [];
    return { id:row.id, owner:row.owner, title:row.title, projectId:row.project_id ?? undefined, alertId:row.alert_id ?? undefined, session:row.session,
      updatedAt:new Date(row.updated_at).toISOString(), turns:turns.map(turn => ({ id:turn.request_id,input:turn.input,question:turn.question,status:turn.status,result:turn.result,time:new Date(turn.created_at).toISOString(),position:String(turn.position) })) };
  }
  private publicChat(chat: Conversation, projects: Project[]) {
    return { id:chat.id, platformId:chat.id,title:chat.title,projectId:chat.projectId,project:projects.find(project => project.id===chat.projectId)?.title,
      alertId:chat.alertId,context:chat.session.context,updatedAt:chat.updatedAt,
      messages:chat.turns.flatMap(turn => [{id:turn.id+":user",position:turn.position,role:"user",text:turn.question},{id:turn.id+":assistant",position:turn.position,role:"assistant",platform:{...turn.result,streaming:false,incomplete:turn.status!=="completed" || turn.result.incomplete,...(turn.status==="running"?{answer:(turn.result.answer??"")+"\n分析仍在进行；刷新后可查看已保存进度。"}:{})} as Record<string,any>}]),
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
  async session(owner: string,id: string,requestId?:string) {
    return this.tx(owner,async client => { await this.recover(client,owner); const chat=await this.load(client,owner,id); const turns=requestId?(await client.query("SELECT request_id,input,result FROM workspace_turns WHERE owner=$1 AND conversation_id=$2 AND request_id=$3 AND status='completed'",[owner,id,requestId])).rows:[]; return {...chat.session,replay:new Map(turns.map(turn=>[turn.request_id,{input:turn.input,result:turn.result}]))}; });
  }
  async start(owner: string,id: string,requestId: string,input: string,question: string) {
    return this.tx(owner,async client => {
      const chat=await this.load(client,owner,id,true); await this.recover(client,owner);
      const previous=(await client.query("SELECT input FROM workspace_turns WHERE owner=$1 AND conversation_id=$2 AND request_id=$3",[owner,id,requestId])).rows[0];
      if(previous) throw new ModuleError(previous.input===input?"此请求已存在，请重放已完成结果或使用新请求编号":"请求编号已用于不同问题",409);
      if((await client.query("SELECT 1 FROM workspace_turns WHERE owner=$1 AND conversation_id=$2 AND status='running'",[owner,id])).rowCount) throw new ModuleError("当前会话正在处理，请稍后重试",409);
      const count=Number((await client.query("SELECT count(*) FROM workspace_turns WHERE owner=$1 AND conversation_id=$2",[owner,id])).rows[0].count);
      if(count>=1000) throw new ModuleError("当前会话已达演示存储上限，请新建会话",409);
      await client.query("INSERT INTO workspace_turns(owner,conversation_id,request_id,input,question,status,result,worker_id,lease_until) VALUES($1,$2,$3,$4,$5,'running',$6,$7,now()+interval '30 seconds')",[owner,id,requestId,input,question,{answer:"",tool_calls:[],trace:[],streaming:true},this.worker]);
      await client.query("UPDATE workspace_conversations SET title=CASE WHEN title='新对话' AND $3 THEN $4 ELSE title END,updated_at=now() WHERE owner=$1 AND id=$2",[owner,id,count===0,question.slice(0,100)]);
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
  async view(owner:string,query:HistoryQuery=historyQuery.parse({})) {
    return this.tx(owner,async client=>{
      await this.recover(client,owner);
      const projects=(await client.query("SELECT * FROM workspace_projects WHERE owner=$1 ORDER BY title",[owner])).rows as Project[];
      if(query.project_id && !projects.some(project=>project.id===query.project_id)) throw new ModuleError("项目不存在或不属于当前用户",404);
      const scope=cursorScope(owner,query),cursor=decodeCursor(query.cursor,scope),pattern="%"+query.q.replace(/[\\%_]/g,"\\$&")+"%";
      const filter="c.owner=$1 AND ($2='' OR c.title ILIKE $3 OR EXISTS(SELECT 1 FROM workspace_turns t WHERE t.owner=c.owner AND t.conversation_id=c.id AND t.question ILIKE $3)) AND ($4::text IS NULL OR c.project_id=$4) AND (NOT $5::boolean OR c.project_id IS NULL) AND ($6::text IS NULL OR c.alert_id=$6)";
      const params=[owner,query.q,pattern,query.project_id??null,query.unassigned==="true",query.alert_id??null];
      const total=Number((await client.query("SELECT count(*) FROM workspace_conversations c WHERE "+filter,params)).rows[0].count);
      const rows=(await client.query(`SELECT c.id,c.title,c.project_id,c.alert_id,c.updated_at,to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,
        (SELECT count(*) FROM workspace_turns t WHERE t.owner=c.owner AND t.conversation_id=c.id) AS turn_count,
        CASE WHEN $2<>'' THEN (SELECT left(t.question,160) FROM workspace_turns t WHERE t.owner=c.owner AND t.conversation_id=c.id AND t.question ILIKE $3 ORDER BY t.position DESC LIMIT 1) END AS matched_question,
        EXISTS(SELECT 1 FROM workspace_turns t WHERE t.owner=c.owner AND t.conversation_id=c.id AND t.status='running') AS running
        FROM workspace_conversations c WHERE ${filter} AND ($7::timestamptz IS NULL OR (c.updated_at,c.id)<($7::timestamptz,$8::text)) ORDER BY c.updated_at DESC,c.id DESC LIMIT $9`,[...params,cursor?.time??null,cursor?.id??null,query.limit+1])).rows;
      const hasMore=rows.length>query.limit,page=rows.slice(0,query.limit),last=page.at(-1);
      const chats=page.map(row=>({id:row.id,platformId:row.id,title:row.title,projectId:row.project_id??undefined,project:projects.find(project=>project.id===row.project_id)?.title,alertId:row.alert_id??undefined,updatedAt:new Date(row.updated_at).toISOString(),turnCount:Number(row.turn_count),running:row.running,matchedQuestion:row.matched_question??undefined}));
      const selected=(await client.query("SELECT selected_id FROM workspace_preferences WHERE owner=$1",[owner])).rows[0];
      return {projects,chats,selectedId:selected?.selected_id??undefined,page:{limit:query.limit,total,hasMore,nextCursor:hasMore&&last?encodeCursor(last.cursor_time,last.id,scope):undefined}};
    });
  }
  async get(owner:string,id:string,query:{limit:number;before?:string}={limit:20}) {
    return this.tx(owner,async client=>{ await this.recover(client,owner); const chat=await this.load(client,owner,id,false,{...query,limit:query.limit+1}); const hasMore=chat.turns.length>query.limit;chat.turns=chat.turns.slice(0,query.limit).reverse(); const before=(chat.turns[0] as Turn&{position?:string})?.position; const projects=(await client.query("SELECT * FROM workspace_projects WHERE owner=$1",[owner])).rows as Project[]; const running=Boolean((await client.query("SELECT 1 FROM workspace_turns WHERE owner=$1 AND conversation_id=$2 AND status='running'",[owner,id])).rowCount); return {...this.publicChat(chat,projects),running,messagesPage:{limit:query.limit,hasMore,before:hasMore?before:undefined}}; });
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
