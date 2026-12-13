import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
export type ModelRequest = { model: string; messages: any[]; tools?: any[]; stream?: boolean; [key:string]:any };
// HTTP protocol fixture only. Production plugin contains no scripted planner.
export async function modelServer() {
  const requests: {path:string;authorization?:string;body:ModelRequest}[]=[];
  const server=createServer(async(req,res)=>{
    let raw=""; for await(const part of req) raw+=part;
    const body:ModelRequest=JSON.parse(raw); requests.push({path:req.url!,authorization:req.headers.authorization,body});
    const user=body.messages.filter(m=>m.role==="user").map(m=>m.content).join("\n");
    const names=new Set((body.tools??[]).map(t=>t.function.name));
    const main=names.has("cluster_diagnose");
    const used=new Set(body.messages.flatMap(m=>(m.tool_calls??[]).map((c:any)=>c.function.name)));
    let tool:string|undefined,args:Record<string,unknown>={};
    if(user.includes("CASE:http500")){res.writeHead(500,{"Content-Type":"application/json"});res.end(JSON.stringify({error:"do-not-expose-test-secret"}));return;}
    if(user.includes("CASE:forbidden")){tool="query_logs";}
    else if(user.includes("CASE:badargs")){tool="cluster_diagnose";args={task:"bad"};}
    else if(user.includes("CASE:greeting")) { /* no tools needed */ }
    else if(main && !user.includes("CASE:direct") && !used.has("cluster_diagnose")){tool="cluster_diagnose";args={task:"分析当前资源 OOM 和容器重启，引用实际证据"};}
    else if(!main||user.includes("CASE:direct")){
      if(!used.has("skill")){tool="skill";args={name:user.includes("CASE:direct")?"cluster-inventory":"cluster-diagnosis"};}
      else if(!used.has("query_cluster_status"))tool="query_cluster_status";
      else if(!user.includes("CASE:direct")&&names.has("query_logs")&&!used.has("query_logs"))tool="query_logs";
    }
    const text=user.includes("CASE:greeting")?"你好，我可以帮你查询集群或委派诊断；本次未查询资源。":user.includes("CASE:direct")?"当前状态查询完成，依据 query_cluster_status；未读取日志。":"集群诊断完成，依据 query_cluster_status"+(names.has("query_logs")?" 与 query_logs":"；没有 Log 模块权限，未读取日志")+"。OOMKilled 不单独证明内存泄漏，缺少历史指标，建议继续核对。";
    if(user.includes("CASE:json")){
      res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({choices:[{index:0,finish_reason:tool?"tool_calls":"stop",message:{role:"assistant",content:tool?null:text,...tool?{tool_calls:[{id:randomUUID(),type:"function",function:{name:tool,arguments:JSON.stringify(args)}}]}:{}}}]}));return;
    }
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    const event=(delta:any,finish:any=null)=>'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:finish}]})+'\r\n\r\n';
    let wire="";
    if(tool){
      const argumentsText=user.includes("CASE:badargs")?"{broken":JSON.stringify(args);
      wire+=event({tool_calls:[{index:0,id:randomUUID(),type:"function",function:{name:tool,arguments:argumentsText.slice(0,3)}}]});
      wire+=event({tool_calls:[{index:0,function:{arguments:argumentsText.slice(3)}}]});
      wire+=event({},"tool_calls");
    }else{
      wire+=event({reasoning_content:"this-is-private-reasoning"});
      for(const chunk of text.match(/.{1,9}/gs)??[])wire+=event({content:chunk});
      if(!user.includes("CASE:truncated"))wire+=event({},"stop");
    }
    wire+='data: [DONE]\r\n\r\n';
    // Split inside UTF-8 and SSE boundaries, not merely between full events.
    const bytes=Buffer.from(wire);
    for(let offset=0;offset<bytes.length;offset+=31){if(res.destroyed)break;res.write(bytes.subarray(offset,offset+31));}
    res.end();
  });
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));const address=server.address();if(!address||typeof address==='string')throw Error('Model fixture port missing');
  return {url:`http://127.0.0.1:${address.port}/v1`,requests,async close(){server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}};
}
