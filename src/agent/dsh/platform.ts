import type { UserIdentity } from "../../auth/identity.js";
import { ToolRegistry } from "../../tools/registry.js";
import { getAwsProvider } from "../../integrations/aws/provider.js";
import type { ToolDefinition } from "../../tools/definitions.js";
import { ModuleStore, ModuleError } from "../../modules/store.js";
import { modules, type ModuleName } from "../../modules/catalog.js";
import { contextualSnapshot, type ChatContext } from "../../modules/chatContext.js";
import { runDshPilot, type PilotEvent } from "./process.js";

const domains: {name:string;module:ModuleName;category:"EKS"|"Log"|"Resource"|"FinOps";description:string}[] = [
  {name:"query_cluster_status",module:"eks",category:"EKS",description:"查询当前授权账号与上下文绑定的集群、节点、Pod 状态和异常。普通查询可直接执行。"},
  {name:"query_logs",module:"eks",category:"Log",description:"读取绑定集群与工作负载的日志。需要 EKS 和 Log 权限。"},
  {name:"query_aws_health",module:"health",category:"Resource",description:"查询授权账号的 AWS Health 事件。"},
  {name:"query_service_cost",module:"cost-explorer",category:"FinOps",description:"查询授权账号指定月份和服务的费用。"},
  {name:"query_certificates",module:"certificates",category:"Resource",description:"只读查询证书与过期状态，不申请或部署证书。"},
  {name:"query_waf",module:"waf",category:"Resource",description:"只读查询 WAF 配置，不变更规则。"},
];
export async function runDshPlatform(store: ModuleStore, identity: UserIdentity, context: ChatContext, message: string,
  emit: (type: string, data?: Record<string, unknown>) => Promise<void>, signal?: AbortSignal) {
  const permitted=domains.filter(d=>identity.modulePermissions.includes(d.category)&&identity.modulePermissions.includes(modules[d.module].permission));
  const definitions:ToolDefinition[]=permitted.map(d=>({
    manifest:{name:d.name,category:d.category,description:d.description,readOnly:true,examples:[],phases:["dsh"]},keywords:[],
    handler:async()=>{
      const snapshots=[];
      for(const account of context.accounts){
        signal?.throwIfAborted();
        await emit("tool_start",{tool:d.name,account,label:"DSH 调用原工具 · "+d.name});
        const snapshot=contextualSnapshot(store,identity.userId,d.module,context,account,d.name==="query_logs");
        snapshots.push(snapshot);
        await emit("tool_result",{tool:d.name,account,result:snapshot,count:snapshot.items.length,label:"假数据查询完成"});
      }
      return {tool:d.name,category:d.category,readonly:true,summary:d.description+" · "+context.accounts.join(" / "),data:{snapshots}};
    },
  }));
  if(!definitions.length)throw new ModuleError("没有可用的授权查询工具",403);
  const registry=new ToolRegistry(getAwsProvider(),identity.modulePermissions,definitions);
  let outputStarted=false;
  const result=await runDshPilot(registry,message+"\n后端绑定的只读上下文："+JSON.stringify(context),async(event:PilotEvent)=>{
    if(event.type==="delta"){
      if(!outputStarted){await emit("answer_start",{mode:"model-stream",label:"内部模型实时输出"});outputStarted=true;}
      await emit("delta",{text:event.text});
    }else await emit("investigation",{step:"dsh",status:"running",label:event.text,agentId:event.agentId});
  },signal);
  return {answer:result.answer,tool_calls:result.calls,runtime:{engine:"dsh",version:"0.2.2-rc.5",model:"internal-openai",data:"mock",root_session_id:result.rootSessionId,events:result.events.filter(e=>e.type!=="delta")},streamed:outputStarted};
}
