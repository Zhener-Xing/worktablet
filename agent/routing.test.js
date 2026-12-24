import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from './loop.js';
const plan=(args)=>({type:'function',id:'plan',function:{name:'start_task',arguments:JSON.stringify(args)}});
const input={prompt:'比较两篇论文，整理一份文献综述'};
test('desktop can delegate to a skill on the first round without exposing task controls',async()=>{
  const result=await runAgent(input,{autoPlan:true,directory:':memory:',model:async({tools})=>{
    assert.ok(tools.some(t=>t.function.name==='start_task'));
    return {tool_calls:[plan({skill:'literature-review'})]};
  }});
  assert.deepEqual(result,{startSkill:'literature-review'});
});
test('delegation rejects mixed actions, altered scope, recursion and unknown skills',async()=>{
  let approvals=0;
  for(const [autoPlan,calls] of [[true,[plan({skill:'auto',prompt:'replace'})]],
      [true,[plan({skill:'auto'}),{...plan({}),id:'a',function:{name:'create_book',arguments:'{}'}}]],
      [false,[plan({skill:'auto'})]],[true,[plan({skill:'unknown'})]]]){
    await assert.rejects(runAgent(input,{autoPlan,directory:':memory:',approve:()=>{approvals++;return true},
      model:async()=>({tool_calls:calls})}));
  }
  assert.equal(approvals,0);
});
