import { afterEach, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceStore } from "../modules/workspaceStore.js";
import { workspaceDatabase, workspaceTransaction } from "../modules/workspaceDatabase.js";
import { importWorkspaceFile } from "../modules/workspaceImport.js";
import { PlatformChat } from "../modules/chat.js";
import { ModuleStore } from "../modules/store.js";
const files:string[]=[];
afterEach(()=>{for(const path of files.splice(0))rmSync(path,{force:true});vi.unstubAllEnvs();});
function source() {
  const now=new Date().toISOString();
  return {version:1 as const,projects:[{owner:"alice",id:"project",title:"Render 排障"}],conversations:[{owner:"alice",id:"imported",title:"Render 历史",projectId:"project",updatedAt:now,
    session:{scope:["wallpaper-prd"],message:"集群状态",context:{accounts:["wallpaper-prd"],topics:["eks"],workload:"render-worker",resourceResolved:true,period:"current",comparePrevious:false,logMinutes:30}},
    turns:[{id:"request",input:"original-input",question:"prd render-worker 状态",status:"completed",result:{answer:"已查询模拟集群",tool_calls:[],trace:[]},time:now}]}],selections:{alice:"imported"},deleted:[{owner:"alice",id:"removed"}]};
}
function file(value:unknown) {const path=join(tmpdir(),"aiops-import-"+crypto.randomUUID()+".json");files.push(path);writeFileSync(path,JSON.stringify(value));return path;}
it("uses a non-superuser role and enforces owner isolation in PostgreSQL itself",async()=>{
  const db=workspaceDatabase(),store=new WorkspaceStore(); await store.ensure("alice","secret","Alice only");
  const role=(await db.pool.query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
  expect(role).toEqual({rolsuper:false,rolbypassrls:false});
  expect((await db.pool.query("SELECT * FROM workspace_conversations")).rows).toEqual([]);
  expect((await workspaceTransaction("bob",client=>client.query("SELECT * FROM workspace_conversations"))).rows).toEqual([]);
  expect((await workspaceTransaction("alice",client=>client.query("SELECT * FROM workspace_conversations"))).rowCount).toBe(1);
  await expect(workspaceTransaction("bob",client=>client.query("INSERT INTO workspace_projects(owner,id,title) VALUES('alice','bad','forged')"))).rejects.toThrow();
  expect((await db.pool.query("SELECT * FROM workspace_conversations")).rows).toEqual([]);
});
it("allows only one concurrent worker per conversation and rejects stale completion",async()=>{
  const first=new WorkspaceStore(),second=new WorkspaceStore(); await first.ensure("alice","race","Race");
  const attempts=await Promise.allSettled([first.start("alice","race","a","a","first"),second.start("alice","race","b","b","second")]);
  expect(attempts.filter(result=>result.status==="fulfilled")).toHaveLength(1);
  const winner=attempts[0].status==="fulfilled"?first:second, loser=winner===first?second:first, id=winner===first?"a":"b";
  await expect(loser.heartbeat("alice","race",id)).rejects.toThrow("租约");
  await workspaceTransaction("alice",client=>client.query("UPDATE workspace_turns SET lease_until=now()-interval '1 second' WHERE owner='alice'"));
  await expect(winner.finish("alice","race",id,{scope:[],message:"stale"},{answer:"must not commit"})).rejects.toThrow("租约");
  expect((await second.session("alice","race")).message).toBe("");
  await second.start("alice","race","replacement","input","continue");
  expect((await first.get("alice","race")).running).toBe(true);
});
it("deduplicates concurrent project creation and rejects foreign-owner association atomically",async()=>{
  const first=new WorkspaceStore(),second=new WorkspaceStore();
  const projects=await Promise.all([first.project("alice","same"),second.project("alice","same")]); expect(projects[0].id).toBe(projects[1].id);
  await expect(second.create("bob",{id:"bad",title:"bad",projectId:projects[0].id})).rejects.toThrow("不属于");
  expect((await second.view("bob")).chats).toEqual([]);
});
it("imports original messages projects contexts selection and tombstones without changing source",async()=>{
  const path=file(source()),before=readFileSync(path,"utf8");
  expect(await importWorkspaceFile(path)).toMatchObject({alreadyImported:false,projects:1,conversations:1,turns:1});
  expect(await importWorkspaceFile(path)).toEqual({alreadyImported:true});
  expect(readFileSync(path,"utf8")).toBe(before);
  const view=await new WorkspaceStore().view("alice");expect(view.selectedId).toBe("imported");expect((await new WorkspaceStore().get("alice","imported")).messages).toHaveLength(2);expect(view.chats[0].project).toBe("Render 排障");
  await expect(new WorkspaceStore().ensure("alice","removed","must not return")).rejects.toThrow("已删除");
  vi.stubEnv("MODEL_PROVIDER","mock");
  const chat=new PlatformChat(new ModuleStore()),result=await chat.chat({channel:"platform",message:"继续查日志",conversation_id:"imported",request_id:crypto.randomUUID()},{userId:"alice",username:"Alice",roles:[],groups:[],modulePermissions:["EKS","Log"]}) as {context:{workload:string;logMinutes:number};tool_calls:{name:string}[]};
  expect(result.context.workload).toBe("render-worker");expect(result.context.logMinutes).toBe(30);expect(result.tool_calls[0].name).toBe("query_logs");
});
it("rolls back an entire conflicting import, leaving existing database and source intact",async()=>{
  const store=new WorkspaceStore(),existing=await store.project("alice","existing"),state=source();
  state.projects=[{owner:"bob",id:"new",title:"must roll back"},{owner:"alice",id:existing.id,title:"collision"}];
  const path=file(state),before=readFileSync(path,"utf8"); await expect(importWorkspaceFile(path)).rejects.toThrow();
  expect((await store.view("bob")).projects).toEqual([]);expect((await store.view("alice")).projects[0].title).toBe("existing");expect((await store.view("alice")).chats).toEqual([]);expect(readFileSync(path,"utf8")).toBe(before);
});
it("rejects corrupt input before writing and marks legacy running turns interrupted",async()=>{
  const bad=file({version:1});await expect(importWorkspaceFile(bad)).rejects.toThrow();expect((await new WorkspaceStore().view("alice")).chats).toEqual([]);
  const state=source();state.conversations[0].turns[0].status="running";await importWorkspaceFile(file(state));
  const chat=await new WorkspaceStore().get("alice","imported");expect(chat.running).toBe(false);expect(chat.messages[1].platform?.incomplete).toBe(true);
});
it("serializes duplicate imports and retains SQL-like user identifiers as plain values",async()=>{
  const path=file(source()),results=await Promise.all([importWorkspaceFile(path),importWorkspaceFile(path)]);expect(results.filter(result=>!result.alreadyImported)).toHaveLength(1);
  const user="bob'; DROP TABLE workspace_projects;--",store=new WorkspaceStore();await store.project(user,"safe");
  expect((await store.view(user)).projects).toHaveLength(1);expect((await store.view("alice")).projects).toHaveLength(1);
});
it("fails explicitly on database outages without falling back to a file",async()=>{
  vi.stubEnv("DATABASE_URL","postgresql://unused:unused@127.0.0.1:1/unavailable");
  const store=new WorkspaceStore();await expect(store.view("alice")).rejects.toMatchObject({status:503});
});
