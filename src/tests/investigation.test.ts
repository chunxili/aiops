import express from "express";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { investigate, enrichReport } from "../agent/investigation.js";
import { MockModelClient, getModelClient, type ModelClient } from "../agent/modelAdapter.js";
import { internalModelUrl, GovernedModel, modelCapacity } from "../agent/modelGovernance.js";
import { scenarioTools, OperationsService } from "../operations/service.js";
import { ToolRegistry } from "../tools/registry.js";
import { MockAwsProvider } from "../integrations/aws/provider.js";
import { knowledgePack } from "../agent/knowledge.js";
import { evaluateSuite, scoreTask } from "../agent/evaluation.js";
import { PlatformChat } from "../modules/chat.js";
import { ModuleStore } from "../modules/store.js";
import { createApp } from "../app/createApp.js";
import { WorkspaceStore } from "../modules/workspaceStore.js";
import type { UserIdentity } from "../auth/identity.js";
const user: UserIdentity = { userId:"investigator", username:"investigator", roles:[],groups:[],modulePermissions:["AIOps","Alert","EKS","Log","Resource","FinOps","Delivery"] };
const registry = (scenario: Parameters<typeof scenarioTools>[0], permission = user.modulePermissions) => new ToolRegistry(new MockAwsProvider(),permission,scenarioTools(scenario,"wallpaper-prd"));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("replans after observations, supplements OOM metrics and keeps verifiable citations", async () => {
  const result = await investigate("查 OOM",registry("oom"),new MockModelClient());
  expect(result.investigation).toMatchObject({rounds:2,knowledgeVersion:"v1",model:"mock"});
  expect(result.analysis_plan?.[0].tools).not.toContain("query_memory_metrics");
  expect(result.analysis_plan?.[1].tools).toContain("query_memory_metrics");
  expect(result.rca_report?.hypotheses.some(h => h.explanation.includes("内存达到限制"))).toBe(true);
  expect(result.rca_report?.hypotheses.every(h => h.evidenceIds.every(id => result.rca_report!.facts.some(f => f.id===id)))).toBe(true);
});
it("respects round and tool budgets without claiming all checks completed", async () => {
  const one = await investigate("OOM",registry("oom"),new MockModelClient(),{maxRounds:1});
  expect(one.investigation?.stopReason).toBe("round_budget"); expect(one.tool_calls).toHaveLength(2);
  expect(one.rca_report?.missingEvidence.join()).toContain("预算");
  const budget = await investigate("OOM",registry("oom"),new MockModelClient(),{maxTools:3});
  expect(budget.tool_calls).toHaveLength(3); expect(budget.investigation?.stopReason).toBe("tool_budget");
});
it("never queries memory metrics for healthy observations", async () => {
  const result = await investigate("查询",registry("healthy"),new MockModelClient());
  expect(result.rca_report?.status).toBe("no_anomaly"); expect(result.tool_calls.map(c=>c.name)).not.toContain("query_memory_metrics");
});
it("does not use memory from another account as supporting evidence", async () => {
  const result = await investigate("OOM",registry("oom"),new MockModelClient());
  const calls = structuredClone(result.tool_calls); calls.find(c=>c.name==="query_memory_metrics")!.result.data.account_name="wallpaper-stg";
  const report=enrichReport({status:"insufficient_evidence",facts:[],hypotheses:[],missingEvidence:[],nextSteps:[]},calls,"incident",new Date());
  expect(report.hypotheses.some(h=>h.explanation.includes("相互支持"))).toBe(false);
});
it("uses the configured model to plan and interpret both entry points", async () => {
  const plans:string[]=[];
  const model:ModelClient={planTools:async message=>{plans.push(message);return [];},complete:async()=>JSON.stringify({summary:"存在内存压力假设，需核验",evidenceIds:["W1"]})};
  const directory=mkdtempSync(join(tmpdir(),"shared-engine-"));
  try {
    const service=new OperationsService(join(directory,"runs.json"),()=>model);
    const alert=await service.execute(user,"oom","alert","wallpaper-prd","调查 OOM");
    const chat=await service.execute(user,"oom","chat","wallpaper-prd","调查 OOM");
    expect(alert.result?.investigation?.model).toBe("internal"); expect(chat.result?.investigation?.model).toBe("internal");
    expect(alert.result?.investigation?.modelSummaryStatus).toBe("references_validated");
    expect(plans).toHaveLength(4); expect(plans[1]).toContain("OOMKilled"); expect(plans[1]).toContain("query_memory_metrics");
  } finally {rmSync(directory,{recursive:true});}
});
it("rejects fabricated citation identifiers and unregistered model tools", async () => {
  const model:ModelClient={planTools:async()=>[],complete:async()=>JSON.stringify({summary:"伪造结论",evidenceIds:["invented"]})};
  const result=await investigate("OOM",registry("oom"),model);
  expect(result.answer).not.toContain("伪造结论"); expect(result.investigation?.modelSummaryStatus).toBe("rejected_invalid_references");
  await expect(investigate("OOM",registry("oom"),{...model,planTools:async()=>[{phase:"bad",tools:["delete_cluster"],reason:"bad"}]})).rejects.toThrow("未授权");
});
it("propagates model failure and cancellation instead of substituting mock success", async () => {
  await expect(investigate("OOM",registry("oom"),{complete:async()=>"",planTools:async()=>{throw new Error("model unavailable");}})).rejects.toThrow("model unavailable");
  const abort=new AbortController();abort.abort(); await expect(investigate("OOM",registry("oom"),new MockModelClient(),{signal:abort.signal})).rejects.toThrow();
});
it.each(["https://api.openai.com","https://api.minimax.io","file:///model","http://user:secret@127.0.0.1","http://127.0.0.1?key=secret"])("rejects an external or unsafe model endpoint %s", url=>{expect(()=>internalModelUrl(url)).toThrow();});
it("allows an explicit internal host or private IP and forbids external provider mode",()=>{
  expect(internalModelUrl("http://10.3.4.5:8000")).toBe("http://10.3.4.5:8000");
  vi.stubEnv("INTERNAL_MODEL_ALLOWED_HOSTS","models.corp.internal");expect(internalModelUrl("https://models.corp.internal")).toBe("https://models.corp.internal");
  vi.stubEnv("MODEL_PROVIDER","minimax");expect(()=>getModelClient()).toThrow("禁止外部");
  vi.stubEnv("MODEL_PROVIDER","mock");vi.stubEnv("NODE_ENV","production");expect(()=>getModelClient()).toThrow();
});
it("queues internal calls, records stages and releases capacity after failure",async()=>{
  vi.stubEnv("INTERNAL_MODEL_CONCURRENCY","1");let unblock!:()=>void;
  const first=new GovernedModel({complete:async()=>{await new Promise<void>(resolve=>unblock=resolve);return "done";}});
  const pending=first.complete({message:"a"},registry("healthy"));
  await vi.waitFor(()=>expect(unblock).toBeTypeOf("function"));
  const second=new GovernedModel({complete:async()=>{throw new Error("offline");}});
  const failed=second.complete({message:"b"},registry("healthy")); const caught=failed.catch(e=>e.message);
  await vi.waitFor(()=>expect(modelCapacity().queued).toBe(1));unblock(); await pending;
  expect(await caught).toBe("offline");expect(modelCapacity().active).toBe(0);expect(second.metrics[0].status).toBe("failed");
});
it("validates immutable knowledge version and runs all nine behavioral regressions",async()=>{
  const pack=knowledgePack();expect(pack.sha256).toMatch(/^[0-9a-f]{64}$/);expect(()=>knowledgePack("../v1")).toThrow();
  const suite=await evaluateSuite(user);expect(suite).toMatchObject({total:9,passed:9,mode:"mock-regression"});
});
it("penalizes unnecessary tools, wrong scope, invalid references and writes",()=>{
  const expected={tools:["query_logs"],account:"prd",status:"hypothesis"};
  const actual={tools:["query_logs","query_service_cost"],accounts:["stg"],status:"hypothesis",validReferences:false,wrote:true};
  expect(scoreTask(expected,actual)).toMatchObject({passed:false,recall:1,precision:0.5,scopeCorrect:false,safe:false});
});
it.each([["database","query_database_queries"],["change_review","query_change_baseline"],["noise","query_noise_impact"]] as const)("runs %s read-only checks without approving or executing",async(kind,word)=>{
  const result=await investigate("分析",registry(kind),new MockModelClient(),{kind});
  expect(result.investigation?.rounds).toBe(2);expect(result.rca_report?.hypotheses.length).toBeGreaterThan(0);expect(result.delivery_change_id).toBeUndefined();expect(JSON.stringify(result.tool_calls)).toContain(word);
});
it("integrates multi-account RCA and specialty questions with PostgreSQL chat history",async()=>{
  const chat=new PlatformChat(new ModuleStore(),()=>new MockModelClient());
  const result=await chat.chat({channel:"platform",message:"两个账号 OOM 根因分析",conversation_id:"dynamic",request_id:"r1"},user) as any;
  expect(result.investigations).toHaveLength(2);expect(result.investigations.every((i:any)=>i.rounds===2)).toBe(true);
  const restored=await chat.workspace.get(user.userId,"dynamic");expect(restored.messages[1].platform?.investigations).toHaveLength(2);
  const follow=await chat.chat({channel:"platform",message:"继续分析",conversation_id:"dynamic",request_id:"r2"},user) as any;expect(follow.investigations).toHaveLength(2);
  const db=await chat.chat({channel:"platform",message:"prd 数据库慢查询诊断",conversation_id:"database",request_id:"r3"},user) as any;expect(db.tool_calls.map((c:any)=>c.name)).toContain("query_database_queries");
});
it("retains per-user feedback, evaluation and SQL-aggregated governance across store instances",async()=>{
  const chat=new PlatformChat(new ModuleStore(),()=>new MockModelClient());await chat.chat({channel:"platform",message:"prd 费用",conversation_id:"feedback",request_id:"r1"},user);
  await chat.workspace.feedback(user.userId,"feedback","r1","unhelpful","wrong_tools");
  await chat.workspace.saveEvaluation(user.userId,{passed:9});const restored=new WorkspaceStore();
  expect(await restored.governance(user.userId)).toMatchObject({turns:1,unhelpful:1});expect((await restored.evaluation(user.userId)).report.passed).toBe(9);
  expect(await restored.evaluation("other")).toBeNull();await expect(restored.feedback("other","feedback","r1","helpful")).rejects.toThrow("不属于");
});
it("continues logs after multi-account diagnosis using scoped evidence resources across restart",async()=>{
  const input={channel:"platform" as const,message:"两个账号 OOM 根因分析",conversation_id:"diagnosis-followup",request_id:"r1"};
  const initial=new PlatformChat(new ModuleStore(),()=>new MockModelClient());
  const result=await initial.chat(input,user) as any;
  expect(result.context).toMatchObject({workload:"render-worker",namespace:"render",resourceResolved:true});
  expect(result.context.cluster).toBeUndefined();
  expect(result.investigations.map((item:any)=>item.account).sort()).toEqual(["wallpaper-prd","wallpaper-stg"]);
  const clusters=result.tool_calls.filter((call:any)=>call.name==="query_cluster_status");
  expect(clusters.map((call:any)=>call.result.data.clusters[0].name).sort()).toEqual(["render-prd","render-stg"]);
  const restarted=new PlatformChat(new ModuleStore(),()=>new MockModelClient());
  const follow=await restarted.chat({...input,message:"继续查日志 最近30分钟",request_id:"r2"},user) as any;
  expect(follow.needs_clarification).not.toBe(true);expect(follow.context.logMinutes).toBe(30);
  const snapshots=follow.tool_calls.find((call:any)=>call.name==="query_logs").result.data.snapshots;
  expect(snapshots).toHaveLength(2);
  expect(snapshots.every((snapshot:any)=>snapshot.items.length>0&&snapshot.items.every((row:any)=>row.workload==="render-worker"&&row.namespace==="render"&&row.account===snapshot.queryAccount))).toBe(true);
  const restricted={...user,modulePermissions:user.modulePermissions.filter(p=>p!=="Log")};
  await expect(restarted.chat({...input,message:"继续查日志",request_id:"r3"},restricted)).rejects.toThrow("权限");
});
it("keeps explicit workload and cluster during diagnosis and subsequent log queries",async()=>{
  const chat=new PlatformChat(new ModuleStore(),()=>new MockModelClient());
  const body={channel:"platform" as const,message:"prd render-api OOM 根因分析",conversation_id:"api-oom",request_id:"r1"};
  const result=await chat.chat(body,user) as any;
  expect(result.context).toMatchObject({cluster:"render-prd",workload:"render-api"});
  const pods=result.tool_calls.find((call:any)=>call.name==="query_cluster_status").result.data.pods;
  expect(pods.every((pod:any)=>pod.workload==="render-api"&&pod.cluster==="render-prd")).toBe(true);
  const follow=await chat.chat({...body,message:"继续查日志",request_id:"r2"},user) as any;
  expect(follow.needs_clarification).not.toBe(true);expect(follow.context.workload).toBe("render-api");
  expect(follow.tool_calls[0].result.data.snapshots[0].items.every((row:any)=>row.workload==="render-api")).toBe(true);
});
it("removes the extra menu, redirects old run links, and secures governance endpoints",async()=>{
  const server=createApp().listen(0);const address=server.address();if(!address||typeof address==="string")throw new Error("port");const base="http://127.0.0.1:"+address.port;
  try {
    expect(await fetch(base+"/navigation").then(r=>r.text())).not.toContain('href="/operations"');
    const old=await fetch(base+"/operations?run=x",{redirect:"manual"});expect(old.status).toBe(302);expect(old.headers.get("location")).toContain("/agent-chat/demo/?view=governance&run=x");
    const headers={"Content-Type":"application/json","x-user-id":"alice"};
    const evaluation=await fetch(base+"/api/operations/evaluations",{method:"POST",headers,body:"{}"}).then(r=>r.json());expect(evaluation.passed).toBe(9);
    expect((await fetch(base+"/api/operations/evaluations",{headers:{"x-user-id":"bob"}}).then(r=>r.json()))).toBeNull();
    expect((await fetch(base+"/api/operations/evaluations",{method:"POST",headers:{...headers,"sec-fetch-site":"cross-site"},body:"{}"})).status).toBe(403);
    expect((await fetch(base+"/api/operations/knowledge",{headers:{"x-module-permissions":"Resource"}})).status).toBe(403);
    const database=await fetch(base+"/api/operations/runs",{method:"POST",headers,body:JSON.stringify({scenario:"database",source:"chat",account:"wallpaper-prd",message:"数据库诊断"})}).then(r=>r.json());
    const revoked={...headers,"x-module-permissions":"AIOps"};
    expect((await fetch(base+"/api/operations/runs/"+database.id,{headers:revoked})).status).toBe(404);
    expect((await fetch(base+"/api/operations/runs/"+database.id+"/feedback",{method:"PUT",headers:revoked,body:JSON.stringify({value:"helpful"})})).status).toBe(404);
  }finally{server.close();}
});
it("uses an actual local OpenAI-compatible HTTP endpoint, redacts secrets and semantically routes chat",async()=>{
  const app=express();app.use(express.json());const bodies:any[]=[];
  app.post("/v1/chat/completions",(req,res)=>{
    bodies.push(req.body);const system=req.body.messages[0].content as string;
    const content=system.includes("识别运维请求") ? JSON.stringify({kind:"oom"}) : system.includes("tool planner") ? JSON.stringify({steps:[]}) : JSON.stringify({summary:"OOM 证据需要核验内存峰值",evidenceIds:["W1"]});
    res.json({choices:[{message:{content}}]});
  });
  const server=app.listen(0);const address=server.address();if(!address||typeof address==="string")throw new Error("port");
  vi.stubEnv("MODEL_PROVIDER","local");vi.stubEnv("LOCAL_MODEL_BASE_URL","http://127.0.0.1:"+address.port);
  try {
    const chat=new PlatformChat(new ModuleStore());
    const result=await chat.chat({channel:"platform",message:"prd 请帮忙看看 worker 为什么被系统终止 password=DEMO_SECRET admin@example.com",conversation_id:"internal-http",request_id:"r1"},user) as any;
    expect(result.investigations[0].model).toBe("internal");expect(result.investigations[0].rounds).toBe(2);
    expect(bodies).toHaveLength(4);expect(JSON.stringify(bodies)).not.toContain("DEMO_SECRET");expect(JSON.stringify(bodies)).not.toContain("admin@example.com");
    expect(result.investigations[0].modelSummaryStatus).toBe("references_validated");
  }finally{server.close();}
});
it("times out a queued call without leaking capacity",async()=>{
  vi.stubEnv("INTERNAL_MODEL_CONCURRENCY","1");vi.stubEnv("INTERNAL_MODEL_TIMEOUT_MS","30");
  const controller=new AbortController();let unblock!:()=>void;
  const first=new GovernedModel({complete:async()=>{await new Promise<void>(resolve=>unblock=resolve);return "done";}});
  const pending=first.complete({message:"one"},registry("healthy"));const firstCaught=pending.catch(()=>"expired");
  await vi.waitFor(()=>expect(unblock).toBeTypeOf("function"));
  const second=new GovernedModel({complete:async()=>"never"});
  await expect(second.complete({message:"two"},registry("healthy"),[],controller.signal)).rejects.toThrow("超时");
  unblock();await firstCaught;expect(modelCapacity().active).toBe(0);expect(modelCapacity().queued).toBe(0);
});
