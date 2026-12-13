import {afterAll,beforeAll,describe,it,expect,vi} from 'vitest';
import {createApp} from '../app/createApp.js';
import {modelServer} from './fixtures/dshModelServer.js';
let model:Awaited<ReturnType<typeof modelServer>>, server:ReturnType<ReturnType<typeof createApp>['listen']>,base:string;
const input=(message:string,id='dsh-chat')=>({channel:'platform',message,conversation_id:id,request_id:crypto.randomUUID()});
async function req(body:unknown,user='alice',permissions='EKS,Log,Resource,FinOps,AIOps,Delivery',stream=false){return fetch(base+'/api/agent/chat',{method:'POST',headers:{'Content-Type':'application/json','x-user-id':user,'x-module-permissions':permissions,...(stream?{Accept:'text/event-stream'}:{})},body:JSON.stringify(body)});}
describe.sequential('DSH through existing platform API',()=>{
 beforeAll(async()=>{model=await modelServer();vi.stubEnv('AGENT_RUNTIME','dsh');vi.stubEnv('MODEL_PROVIDER','mock');vi.stubEnv('AIOPS_AWS_MODE','mock');vi.stubEnv('DSH_MODEL_BASE_URL',model.url);vi.stubEnv('DSH_MODEL_NAME','internal-test');server=createApp().listen(0);const a=server.address();if(!a||typeof a==='string')throw Error('port');base='http://127.0.0.1:'+a.port;});
 afterAll(async()=>{await model.close();await new Promise<void>(r=>server.close(()=>r()));vi.unstubAllEnvs();});
 it('streams real model deltas and delegates over two bound accounts',async()=>{
  const response=await req(input('两个账号 OOM 根因分析'),undefined,undefined,true);expect(response.status).toBe(200);const text=await response.text();
  const events=text.split('\n').filter(l=>l.startsWith('data:')).map(l=>JSON.parse(l.slice(5)));
  const result=events.find(e=>e.type==='done')?.result;expect(result?.runtime.engine).toBe('dsh');expect(result.accounts).toHaveLength(2);
  expect(result.tool_calls.map((c:any)=>c.name)).toEqual(['query_cluster_status','query_logs']);expect(result.tool_calls[0].result.data.snapshots).toHaveLength(2);
  expect(events.filter(e=>e.type==='delta').map(e=>e.text).join('')).toBe(result.answer);
  expect(events.some(e=>e.type==='investigation'&&e.label.includes('cluster-diagnosis'))).toBe(true);
 },30000);
 it('keeps multi-turn scope, persistence, replay and owner isolation',async()=>{
  const body=input('CASE:direct stg 集群状态','persistent');const a=await(await req(body)).json();expect(a.runtime.engine).toBe('dsh');
  const count=model.requests.length;expect((await(await req(body)).json()).answer).toBe(a.answer);expect(model.requests.length).toBe(count);
  const b=await(await req(input('CASE:direct 继续看看','persistent'))).json();expect(b.accounts).toEqual(['wallpaper-stg']);
  const other=await(await req(input('继续看看','persistent'),'bob')).json();expect(other.needs_clarification).toBe(true);
 },30000);
 it('preserves module restrictions and existing human change approval',async()=>{
  const r=await(await req(input('stg OOM 分析','limited'),'limited','EKS')).json();expect(r.tool_calls.map((c:any)=>c.name)).toEqual(['query_cluster_status']);
  const change=await(await req(input('stg WAF 封禁 198.51.100.5','change'))).json();expect(change.change.status).toBe('pending_approval');
  const forbidden=await req(input('stg WAF 封禁 198.51.100.5','change-no'),'limited','EKS');expect(forbidden.status).toBe(403);
 },30000);
 it('never reports model failure as successful analysis and retains navigation routes',async()=>{
  const r=await req(input('stg CASE:http500','fail'));expect(r.status).toBeGreaterThanOrEqual(400);expect(await r.text()).not.toContain('do-not-expose-test-secret');
  expect((await fetch(base+'/agent-chat/demo/')).status).toBe(200);
 },30000);
});
