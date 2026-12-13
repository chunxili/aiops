import { openAIStream } from './openai-compatible.mjs';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
export const name='aiops-pilot';
export const inject=['llm','tools','agents','subagents'];

export async function apply(ctx) {
  const url=process.env.AIOPS_DSH_BRIDGE_URL;
  const token=process.env.AIOPS_DSH_BRIDGE_TOKEN;
  if(!url||!token)throw Error('Missing AIOps bridge');
  async function bridge(route,body,signal){
    const response=await fetch(url+route,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify(body),signal});
    const data=await response.json();if(!response.ok)throw Error(data.detail??'AIOps bridge rejected request');return data;
  }
  const catalog=await bridge('/catalog',{});
  const config = { baseUrl: process.env.DSH_MODEL_BASE_URL, model: process.env.DSH_MODEL_NAME, apiKey: process.env.DSH_MODEL_API_KEY, timeoutMs: Number(process.env.DSH_MODEL_TIMEOUT_MS) };
  if (!config.baseUrl || !config.model) throw Error('Missing internal model configuration');
  let modelCalls = 0;
  class InternalAdapter extends LlmAdapter {
    async *stream(options) {
      if (++modelCalls > 12) throw Error('DSH model-call budget exhausted');
      for await (const chunk of openAIStream(options, config)) {
        if (chunk.type === 'text-delta' && options.sessionId === catalog.rootSessionId) {
          await bridge('/event', { type: 'delta', text: chunk.text }, options.signal);
        }
        yield chunk;
      }
    }
  }
  ctx.llm.registerAdapter(['aiops-internal'], new InternalAdapter());
  for(const tool of catalog.tools){
    ctx.tools.register(defineTool({name:tool.name,description:tool.description,parameters:{},
      output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
      async execute(_args,exec){
        await bridge('/event',{type:'status',text:'工具调用 · '+tool.name,agentId:exec.agent?.id},exec.signal);
        return bridge('/tool',{name:tool.name},exec.signal);
      }}));
  }
  if(catalog.canDelegate) ctx.tools.register(defineTool({name:'cluster_diagnose',description:'委派 Kubernetes 集群诊断 Agent，使用独立会话和 cluster-diagnosis Skill，只读查询当前绑定账号。',parameters:{task:{type:'string',required:true,description:'交给专业 Agent 的具体问题；不要扩张绑定账号范围。'}},
    output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(args,exec){
      if(!exec.agent)throw Error('Agent required');
      await bridge('/event',{type:'status',text:'主 Agent → 委派集群诊断 Agent'},exec.signal);
      const child=await ctx.subagents.startActivation({provider:'spawn',parent:exec.agent,prompt:[{type:'text',text:'你是集群诊断专业 Agent。先调用 skill 加载 cluster-diagnosis，再查询当前授权目标的集群状态与必要日志。任务：'+args.task+'\n原问题与范围：'+catalog.question}],label:'集群诊断 Agent',name:'cluster-diagnosis',delivery:'caller',signal:exec.signal,maxDepth:1});
      try{
        const result=await child.result;
        if(result.stopReason!=='completed')throw Error('Cluster agent did not complete: '+result.stopReason);
        await bridge('/event',{type:'status',text:'集群诊断完成 → 主 Agent 汇总',agentId:child.childId},exec.signal);
        return {agent:'cluster-diagnosis',sessionId:child.childId,output:result.output};
      }finally{await child.dispose();}
    }}));
  ctx.on('agent/created',async ({agent})=>{
    const child=agent.session.meta?.origin==='subagent'||agent.session.header?.origin==='subagent'||agent.id!==catalog.rootSessionId;
    agent.ctx.tools.restrict({allow:child?['skill',...catalog.tools.filter(t=>['query_cluster_status','query_logs'].includes(t.name)).map(t=>t.name)]:[...(catalog.canDelegate?['cluster_diagnose']:[]),'skill',...catalog.tools.map(t=>t.name)]});
    await bridge('/event',{type:'status',text:child?'DSH 集群诊断 Agent 已创建':'DSH 主 Agent 已创建',agentId:agent.id});
  });
  ctx.on('tools/post-execute',async (exec,result,next)=>{
    if(result.isError)await bridge('/failure',{tool:exec.name});
    if(exec.name==='skill'&&!result.isError)await bridge('/event',{type:'status',text:'已加载 Skill · '+String(exec.args?.name??exec.arguments?.name??'专业方法')});
    return next();
  });
}
