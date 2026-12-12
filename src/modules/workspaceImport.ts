import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { workspaceDatabase } from "./workspaceDatabase.js";

const id = z.string().min(1).max(200);
const context = z.object({ accounts:z.array(z.string()),topics:z.array(z.enum(["eks","logs","cost","health","certificates","waf"])),cluster:z.string().optional(),workload:z.string().optional(),pod:z.string().optional(),namespace:z.string().optional(),resourceResolved:z.boolean().optional(),service:z.enum(["EC2","EKS","CloudWatch"]).optional(),period:z.enum(["current","previous"]),comparePrevious:z.boolean(),logMinutes:z.number().min(1).max(1440) });
const legacy = z.object({ version:z.literal(1),projects:z.array(z.object({owner:id,id,title:z.string().min(1).max(100)})),
  conversations:z.array(z.object({owner:id,id,title:z.string().max(100),projectId:id.optional(),alertId:id.optional(),updatedAt:z.string().datetime(),
    session:z.object({scope:z.array(z.string()),message:z.string(),pending:z.string().optional(),context:context.optional()}),
    turns:z.array(z.object({id,input:z.string(),question:z.string(),status:z.enum(["running","completed","interrupted","failed"]),result:z.record(z.unknown()),time:z.string().datetime()}))})),
  selections:z.record(z.string()),deleted:z.array(z.object({owner:id,id})) });

export async function importWorkspaceFile(path: string) {
  if (statSync(path).size > 100_000_000) throw new Error("Legacy workspace file exceeds the demo import limit.");
  const bytes=readFileSync(path), state=legacy.parse(JSON.parse(bytes.toString("utf8"))), checksum=createHash("sha256").update(bytes).digest("hex");
  const {pool,ready}=workspaceDatabase(); await ready; const client=await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",["workspace-import:"+checksum]);
    if((await client.query("SELECT 1 FROM workspace_imports WHERE checksum=$1",[checksum])).rowCount) { await client.query("COMMIT"); return {alreadyImported:true}; }
    const owner = async (value:string)=>{ await client.query("SELECT set_config('aiops.owner',$1,true)",[value]); };
    for(const project of state.projects) { await owner(project.owner); await client.query("INSERT INTO workspace_projects(owner,id,title) VALUES($1,$2,$3)",[project.owner,project.id,project.title]); }
    let turns=0;
    for(const chat of state.conversations) {
      await owner(chat.owner);
      await client.query("INSERT INTO workspace_conversations(owner,id,title,project_id,alert_id,session,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)",[chat.owner,chat.id,chat.title,chat.projectId,chat.alertId,chat.session,chat.updatedAt]);
      for(const turn of chat.turns) {
        const running=turn.status==="running";
        const result=running?{...turn.result,incomplete:true,streaming:false,answer:String(turn.result.answer??"")+"\n迁移前的分析未完成，可以继续追问。"}:turn.result;
        await client.query("INSERT INTO workspace_turns(owner,conversation_id,request_id,input,question,status,result,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[chat.owner,chat.id,turn.id,turn.input,turn.question,running?"interrupted":turn.status,result,turn.time]); turns++;
      }
    }
    for(const deleted of state.deleted) { await owner(deleted.owner); await client.query("INSERT INTO workspace_deleted(owner,id) VALUES($1,$2)",[deleted.owner,deleted.id]); }
    for(const [user,selected] of Object.entries(state.selections)) { await owner(user); await client.query("INSERT INTO workspace_preferences(owner,selected_id) VALUES($1,$2)",[user,selected]); }
    const counts={projects:state.projects.length,conversations:state.conversations.length,turns};
    await client.query("INSERT INTO workspace_imports(checksum,counts) VALUES($1,$2)",[checksum,counts]); await client.query("COMMIT"); return {alreadyImported:false,...counts};
  } catch(error) { await client.query("ROLLBACK"); throw error; }
  finally {client.release();}
}
