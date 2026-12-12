import { afterEach,expect,it,vi } from "vitest";
import { createApp } from "../app/createApp.js";
import { WorkspaceStore } from "../modules/workspaceStore.js";
import { workspaceTransaction } from "../modules/workspaceDatabase.js";
import { seedWorkspaceHistory } from "../modules/workspaceDemo.js";
afterEach(()=>vi.unstubAllEnvs());
const owner="demo-alice",root="/api/agent/workspace";
async function fixture(test:(request:(path?:string,user?:string,permissions?:string)=>Promise<Response>,store:WorkspaceStore)=>Promise<void>,seed=true) {
  vi.stubEnv("NAVIGATION_DEMO","true");vi.stubEnv("MODEL_PROVIDER","mock");
  if(seed) await seedWorkspaceHistory(owner);
  const app=createApp(),server=app.listen(0),address=server.address();if(!address||typeof address==="string")throw new Error("No port");
  const request=(path="",user=owner,permissions?:string)=>fetch("http://127.0.0.1:"+address.port+root+path,{headers:{"x-user-id":user,...(permissions?{"x-module-permissions":permissions}:{})}});
  try {await test(request,app.locals.workspace);}finally{server.closeAllConnections();server.close();}
}
it("returns a bounded metadata-only page and loads only the selected conversation on demand",()=>fixture(async(request,store)=>{
  await store.select(owner,"history-demo-055");
  const detail=vi.spyOn(store,"get"),response=await request(),text=await response.text(),page=JSON.parse(text);
  expect(page.chats).toHaveLength(20);expect(page.page.total).toBe(55);expect(page.page.hasMore).toBe(true);expect(page.selectedId).toBe("history-demo-055");expect(detail).not.toHaveBeenCalled();
  expect(text.length).toBeLessThan(18000);
  for(const item of page.chats){expect(item.messages).toBeUndefined();expect(item.context).toBeUndefined();expect(item.tool_calls).toBeUndefined();}
  expect(page.chats.some((item:{id:string})=>item.id==="history-demo-055")).toBe(false);
  expect((await(await request("/conversations/history-demo-055")).json()).messages).toHaveLength(2);expect(detail).toHaveBeenCalledOnce();
}));
it("walks cursor pages without duplicates and keeps a deterministic order",()=>fixture(async request=>{
  const ids:string[]=[];let cursor:string|undefined;
  do{const page=await(await request("?limit=7"+(cursor?"&cursor="+encodeURIComponent(cursor):""))).json();ids.push(...page.chats.map((item:{id:string})=>item.id));cursor=page.page.nextCursor;if(!page.page.hasMore)expect(cursor).toBeUndefined();}while(cursor);
  expect(ids).toHaveLength(55);expect(new Set(ids).size).toBe(55);expect(ids[0]).toBe("history-demo-001");expect(ids.at(-1)).toBe("history-demo-055");
}));
it("preserves PostgreSQL microsecond precision in cursors",()=>fixture(async request=>{
  await workspaceTransaction(owner,async client=>{for(let i=1;i<=5;i++)await client.query("INSERT INTO workspace_conversations(owner,id,title,updated_at) VALUES($1,$2,'micro','2026-12-12T05:00:00Z'::timestamptz + $3*interval '1 microsecond')",[owner,"micro-"+i,i]);});
  const ids:string[]=[];let cursor:string|undefined;do{const page=await(await request("?limit=1"+(cursor?"&cursor="+encodeURIComponent(cursor):""))).json();ids.push(...page.chats.map((item:{id:string})=>item.id));cursor=page.page.nextCursor;}while(cursor);
  expect(ids).toEqual(["micro-5","micro-4","micro-3","micro-2","micro-1"]);
},false));
it("searches titles and unloaded old questions, returning only a short matching snippet",()=>fixture(async request=>{
  const page=await(await request("?q="+encodeURIComponent("分页定位标记-05"))).json();expect(page.chats).toHaveLength(1);expect(page.chats[0].id).toBe("history-demo-001");expect(page.chats[0].matchedQuestion).toContain("分页定位标记-05");expect(page.chats[0].matchedQuestion.length).toBeLessThanOrEqual(160);expect(page.chats[0].messages).toBeUndefined();
  const detail=await(await request("/conversations/history-demo-001")).json();expect(detail.messages.some((item:{text?:string})=>item.text?.includes("分页定位标记-05"))).toBe(false);
  const title=await(await request("?q="+encodeURIComponent("EC2 费用"))).json();expect(title.page.total).toBe(18);
}));
it("filters projects and unassigned conversations, combining filters with search",()=>fixture(async request=>{
  const all=await(await request()).json(),project=all.projects.find((item:{title:string})=>item.title==="演示 · 费用分析");
  const costs=await(await request("?project_id="+project.id+"&q=EC2")).json();expect(costs.page.total).toBe(18);expect(costs.chats.every((item:{projectId:string})=>item.projectId===project.id)).toBe(true);
  const personal=await(await request("?unassigned=true")).json();expect(personal.page.total).toBe(18);expect(personal.chats.every((item:{projectId?:string})=>!item.projectId)).toBe(true);
  expect((await request("?project_id="+project.id,"demo-bob")).status).toBe(404);
}));
it("pages old messages chronologically without overlap and retains current context",()=>fixture(async(request,store)=>{
  const ids:string[]=[];let before:string|undefined,first=true;
  do{const page=await(await request("/conversations/history-demo-001?limit=13"+(before?"&before="+before:""))).json();expect(page.messages.length).toBeLessThanOrEqual(26);expect(page.context.workload).toBe("render-worker");
    for(let index=0;index<page.messages.length;index+=2){expect(page.messages[index].role).toBe("user");expect(page.messages[index+1].role).toBe("assistant");if(index>0)expect(BigInt(page.messages[index].position)>BigInt(page.messages[index-2].position)).toBe(true);}
    if(first){expect(page.messages[0].text).toContain("68");first=false;}ids.push(...page.messages.map((item:{id:string})=>item.id));before=page.messagesPage.before;
  }while(before);
  expect(ids).toHaveLength(160);expect(new Set(ids).size).toBe(160);
  expect((await store.session(owner,"history-demo-001")).replay.size).toBe(0);
  expect((await store.session(owner,"history-demo-001","demo-turn-80")).replay.size).toBe(1);
}));
it("enforces cursor scope, validation, literal search characters and SQL parameterization",()=>fixture(async(request,store)=>{
  const page=await(await request("?limit=3")).json(),cursor=encodeURIComponent(page.page.nextCursor);
  expect((await request("?limit=3&cursor="+cursor,"demo-bob")).status).toBe(422);
  expect((await request("?q=different&cursor="+cursor)).status).toBe(422);
  for(const query of ["limit=0","limit=51","limit=1.5","cursor=broken","unexpected=true","q="+"x".repeat(101)])expect((await request("?"+query)).status).toBe(422);
  for(const query of ["before=0","before=invalid","before=9223372036854775808","limit=51"])expect((await request("/conversations/history-demo-001?"+query)).status).toBe(422);
  await store.create(owner,{id:"literal",title:"Rate 100%_test"});
  expect((await(await request("?q="+encodeURIComponent("%_"))).json()).chats.map((item:{id:string})=>item.id)).toEqual(["literal"]);
  expect((await(await request("?q="+encodeURIComponent("'; DROP TABLE workspace_turns;--"))).json()).page.total).toBe(0);
  expect((await request("/conversations/history-demo-001","demo-bob")).status).toBe(404);
}));
it("rechecks permissions on every older-message page and never searches hidden answers",()=>fixture(async request=>{
  await workspaceTransaction(owner,client=>client.query("UPDATE workspace_turns SET result=$2 WHERE owner=$1 AND conversation_id='history-demo-001' AND request_id='demo-turn-5'",[owner,{answer:"private-cost-999",tool_calls:[{name:"query_service_cost",result:{category:"FinOps"}}]}]));
  const first=await(await request("/conversations/history-demo-001?limit=50",owner,"EKS")).json();
  const old=await(await request("/conversations/history-demo-001?limit=50&before="+first.messagesPage.before,owner,"EKS")).json();
  const answer=old.messages.find((message:{id:string})=>message.id==="demo-turn-5:assistant");expect(answer.platform.answer).toContain("已隐藏");expect(answer.platform.tool_calls).toEqual([]);
  expect((await(await request("?q=private-cost-999",owner,"EKS")).json()).page.total).toBe(0);
}));
it("continues safely after a cursor boundary conversation is deleted",()=>fixture(async(request,store)=>{
  const first=await(await request("?limit=20")).json();await store.remove(owner,first.chats.at(-1).id);
  const next=await(await request("?limit=20&cursor="+encodeURIComponent(first.page.nextCursor))).json();expect(next.chats).toHaveLength(20);expect(next.page.total).toBe(54);
  expect(next.chats.some((item:{id:string})=>first.chats.some((old:{id:string})=>item.id===old.id))).toBe(false);
}));
it("seeds mock history idempotently and refuses production or non-demo users",()=>fixture(async()=>{
  expect((await seedWorkspaceHistory(owner)).created).toBe(0);
  await expect(seedWorkspaceHistory("company-user")).rejects.toThrow("restricted");
  vi.stubEnv("NODE_ENV","production");await expect(seedWorkspaceHistory(owner)).rejects.toThrow("restricted");
}));
