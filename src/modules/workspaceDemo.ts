import { WorkspaceStore } from "./workspaceStore.js";
import { workspaceTransaction } from "./workspaceDatabase.js";
export async function seedWorkspaceHistory(owner="demo-alice") {
  if(process.env.NAVIGATION_DEMO!=="true" || process.env.MODEL_PROVIDER!=="mock" || process.env.NODE_ENV==="production" || !["demo-alice","demo-bob","local-user"].includes(owner)) throw new Error("History seeding is restricted to explicit local mock users.");
  const store=new WorkspaceStore(),render=await store.project(owner,"演示 · 集群巡检"),cost=await store.project(owner,"演示 · 费用分析");
  return workspaceTransaction(owner,async client=>{
    let created=0;
    for(let i=0;i<55;i++) {
      const id="history-demo-"+String(i+1).padStart(3,"0"),isCost=i%3===1;
      if((await client.query("SELECT 1 FROM workspace_deleted WHERE owner=$1 AND id=$2",[owner,id])).rowCount) continue;
      const context=isCost?{accounts:["wallpaper-prd"],topics:["cost"],service:"EC2",period:"current",comparePrevious:false,logMinutes:60}:{accounts:["wallpaper-prd"],topics:["eks"],workload:"render-worker",resourceResolved:true,period:"current",comparePrevious:false,logMinutes:30};
      const title=i===0?"分页演示 · 80 轮 Render 排障":`演示历史 ${String(i+1).padStart(2,"0")} · ${isCost?"EC2 费用":"Render 巡检"}`;
      const result=await client.query("INSERT INTO workspace_conversations(owner,id,title,project_id,session,updated_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id",[owner,id,title,i%3===2?null:isCost?cost.id:render.id,{scope:context.accounts,message:isCost?"费用查询":"集群状态",context},new Date(Date.now()-i*60000)]);
      if(!result.rowCount) continue;
      created++;
      const turns=Array.from({length:i===0?80:1},(_,index)=>({request_id:"demo-turn-"+(index+1),input:"demo-history",question:`假数据提问 ${index+1}：${isCost?"查询 EC2 费用":"查询 render-worker 状态"}${i===0&&index===4?" · 分页定位标记-05":""}`,result:{mode:"mock",answer:`这是第 ${index+1} 轮历史假数据，用于验证分页和追问，不代表真实云查询。`,tool_calls:[],trace:[],context},created_at:new Date(Date.now()-((i===0?80:1)-index)*60000).toISOString()}));
      await client.query("INSERT INTO workspace_turns(owner,conversation_id,request_id,input,question,status,result,created_at) SELECT $1,$2,t.request_id,t.input,t.question,'completed',t.result,t.created_at FROM jsonb_to_recordset($3::jsonb) AS t(request_id text,input text,question text,result jsonb,created_at timestamptz)",[owner,id,JSON.stringify(turns)]);
    }
    return {created,owner,mode:"mock"};
  });
}
