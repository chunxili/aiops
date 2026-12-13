import {expect,it,vi,afterEach} from 'vitest';
// @ts-expect-error The adapter is shared with the isolated native DSH ESM plugin.
import * as adapter from '../../deploy/dsh-pilot/openai-compatible.mjs';
afterEach(()=>vi.unstubAllGlobals());
it('normalizes OpenAI endpoints and rejects URL credentials',()=>{for(const base of ['http://localhost:9','http://localhost:9/v1/','http://localhost:9/v1/chat/completions'])expect(adapter.completionEndpoint(base)).toBe('http://localhost:9/v1/chat/completions');expect(()=>adapter.completionEndpoint('http://secret@localhost:9')).toThrow();});
it('preserves tool-call identities and ordered Skill instructions in projection',()=>{
 const messages=adapter.projectMessages({system:'system',messages:[{role:'user',content:[{type:'text',text:'question'}]},{role:'assistant',content:[{type:'tool-call',id:'call1',name:'skill',arguments:'{"name":"cluster-diagnosis"}'}]},{role:'tool',toolCallId:'call1',content:[{type:'text',text:'skill content'}]},{role:'developer',content:[{type:'text',text:'loaded instructions'}]}]});
 expect(messages[2].tool_calls[0].id).toBe('call1');expect(messages[3].tool_call_id).toBe('call1');expect(messages[4]).toEqual({role:'system',content:'loaded instructions'});
 expect(()=>adapter.projectMessages({messages:[{role:'tool',content:'missing id'}]})).toThrow();
});
const config={baseUrl:'http://127.0.0.1:9/v1',model:'internal',timeoutMs:1000};
async function chunks(body:unknown){vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify(body),{headers:{'Content-Type':'application/json'}})));const result=[];for await(const chunk of adapter.openAIStream({messages:[],tools:[{name:'query_cluster_status',parameters:{type:'object'}}]},config))result.push(chunk);return result;}
it('accepts multiple authorized calls and rejects duplicate ids and incomplete responses',async()=>{
 const call=(id:string)=>({id,type:'function',function:{name:'query_cluster_status',arguments:'{}'}});
 const answer=(calls:unknown[],finish='tool_calls')=>({choices:[{message:{tool_calls:calls},finish_reason:finish}]});
 expect((await chunks(answer([call('a'),call('b')]))).filter((c:any)=>c.type==='tool-call-delta')).toHaveLength(2);
 await expect(chunks(answer([call('a'),call('a')]))).rejects.toThrow(/duplicate/);
 await expect(chunks(answer([], 'length'))).rejects.toThrow(/complete/);
 await expect(chunks(answer([]))).rejects.toThrow(/without calls/);
});
