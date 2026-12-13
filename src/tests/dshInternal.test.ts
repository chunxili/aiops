import { beforeAll,afterAll,describe,it,expect,vi } from "vitest";
import { modelServer } from "./fixtures/dshModelServer.js";
import { runDshPilot } from "../agent/dsh/process.js";
import { pilotRegistry } from "../agent/dsh/fixtures.js";
import { dshModelConfig } from "../agent/dsh/config.js";
import { ToolRegistry } from "../tools/registry.js";
import { toolDefinitions } from "../tools/definitions.js";
import { MockAwsProvider } from "../integrations/aws/provider.js";
const identity={userId:"alice",username:"alice",roles:[],groups:[],modulePermissions:["EKS","Log"]};
const target={account:"Wallpaper STG",cluster:"platform-staging"};
let model:Awaited<ReturnType<typeof modelServer>>;
describe.sequential("DSH internal OpenAI model protocol",()=>{
 beforeAll(async()=>{model=await modelServer();vi.stubEnv("DSH_MODEL_BASE_URL",model.url);vi.stubEnv("DSH_MODEL_NAME","test-internal-model");vi.stubEnv("DSH_MODEL_API_KEY","test-key-not-for-logs");vi.stubEnv("DSH_MODEL_TIMEOUT_MS","5000");vi.stubEnv("AIOPS_AWS_MODE","mock");});
 afterAll(async()=>{await model.close();vi.unstubAllEnvs();});
 it("lets the model delegate, load native Skill and call existing registry",async()=>{
  const r=await runDshPilot(pilotRegistry(target,identity),"诊断 Pod 重启");
  expect(r.calls.map(c=>c.name)).toEqual(["query_cluster_status","query_logs"]);
  expect(r.events.some(e=>e.text.includes("委派"))).toBe(true);expect(r.events.some(e=>e.text.includes("cluster-diagnosis"))).toBe(true);
  expect(r.answer).toContain("OOMKilled");expect(JSON.stringify(r)).not.toContain("test-key-not-for-logs");
  expect(r.events.filter(e=>e.type==="delta").map(e=>e.text).join("")).toBe(r.answer);
  expect(model.requests.every(r=>r.path==="/v1/chat/completions"&&r.authorization==="Bearer test-key-not-for-logs")).toBe(true);
  expect(model.requests.some(r=>r.body.messages.some(m=>m.role==="tool"&&typeof m.tool_call_id==="string"))).toBe(true);
  expect(JSON.stringify(r)).not.toContain("this-is-private-reasoning");
 },30000);
 it("allows direct inventory and selects a different Skill, without delegation or logs",async()=>{
  const r=await runDshPilot(pilotRegistry(target,identity),"CASE:direct 查询状态");expect(r.calls.map(c=>c.name)).toEqual(["query_cluster_status"]);
  expect(r.events.some(e=>e.text.includes("cluster-inventory"))).toBe(true);expect(r.events.some(e=>e.text.includes("委派"))).toBe(false);
 },30000);
 it("allows a conversational answer without inventing tools",async()=>{
  const r=await runDshPilot(pilotRegistry(target,identity),"CASE:greeting 你好");expect(r.calls).toEqual([]);expect(r.answer).toContain("未查询资源");
 },30000);
 it("supports a server returning JSON instead of SSE",async()=>{
  const r=await runDshPilot(pilotRegistry(target,identity),"CASE:json CASE:direct");expect(r.calls).toHaveLength(1);expect(r.answer).toContain("状态查询完成");
 },30000);
 it("does not offer or call logs without permission",async()=>{
  const start=model.requests.length;const r=await runDshPilot(pilotRegistry(target,{...identity,modulePermissions:["EKS"]}),"诊断 Pod");expect(r.calls.map(c=>c.name)).toEqual(["query_cluster_status"]);
  expect(r.answer).toContain("没有 Log");expect(model.requests.slice(start).every(r=>!r.body.tools?.some(t=>t.function.name==="query_logs"))).toBe(true);
 },30000);
 it("fails closed on unauthorized tool selection",async()=>{
  await expect(runDshPilot(pilotRegistry(target,{...identity,modulePermissions:["EKS"]}),"CASE:forbidden")).rejects.toThrow();
 },30000);
 it("rejects malformed tool arguments and truncated SSE instead of fallback",async()=>{
  await expect(runDshPilot(pilotRegistry(target,identity),"CASE:badargs")).rejects.toThrow();
  await expect(runDshPilot(pilotRegistry(target,identity),"CASE:greeting CASE:truncated")).rejects.toThrow();
 },30000);
 it("returns a safe failure for model HTTP errors",async()=>{
  try{await runDshPilot(pilotRegistry(target,identity),"CASE:http500");throw Error("expected failure");}catch(e){expect(String(e)).not.toContain("do-not-expose-test-secret");expect(String(e)).not.toContain("test-key-not-for-logs");expect(String(e)).toMatch(/DSH|model|模型/);}
 },30000);
 it("propagates original tool failure",async()=>{
  const registry=new ToolRegistry(new MockAwsProvider(),["EKS"],toolDefinitions.filter(d=>d.manifest.name==="query_cluster_status").map(d=>({...d,handler:async()=>{throw Error("fixture failure");}})));
  await expect(runDshPilot(registry,"CASE:direct")).rejects.toThrow();
 },30000);
 it("cancels a real running DSH child",async()=>{
  const controller=new AbortController();await expect(runDshPilot(pilotRegistry(target,identity),"诊断",e=>{if(e.text==="DSH 集群诊断 Agent 已创建")controller.abort();},controller.signal)).rejects.toThrow(/取消|超时/);
 },30000);
 it("requires explicit internal configuration and rejects external model hosts",()=>{
  const save=process.env.DSH_MODEL_BASE_URL;process.env.DSH_MODEL_BASE_URL="https://example.com/v1";expect(()=>dshModelConfig()).toThrow(/白名单/);process.env.DSH_MODEL_BASE_URL=save;
  const name=process.env.DSH_MODEL_NAME;delete process.env.DSH_MODEL_NAME;delete process.env.LOCAL_MODEL_NAME;expect(()=>dshModelConfig()).toThrow(/配置/);process.env.DSH_MODEL_NAME=name;
 });
});
