import cloud from '../daily/tools/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deepseek } from './models.js';
import { runAgent } from './loop.js';
import { runTask } from './scheduler.js';

const frame = (delta,finish_reason=null,usage=null) =>
  'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}],usage})+'\r\n\r\n';
const done = 'data: [DONE]\r\n\r\n';
function transport(t,body) {
  t.mock.method(cloud,'modelRequest',async (provider,payload)=>{
    assert.equal(provider,'deepseek');
    assert.equal(payload.stream,true);
    return new Response(body,{headers:{'Content-Type':'text/event-stream'}});
  });
}

test('SSE emits text before the final frame, preserving split UTF-8 and usage',async t=>{
  let pipe,usage;
  transport(t,new ReadableStream({start(controller){pipe=controller;}}));
  const parts=[];
  const first=Promise.withResolvers();
  const reply=deepseek({messages:[],onDelta:s=>{parts.push(s);first.resolve();},onUsage:u=>{usage=u;}});
  const prefix=': keep-alive\r\n\r\n'+frame({role:'assistant',reasoning_content:'private'})+frame({content:'**例题** 🧮'});
  for (const byte of Buffer.from(prefix)) pipe.enqueue(Uint8Array.of(byte));
  await first.promise;
  assert.deepEqual(parts,['**例题** 🧮']);
  const math='$$\\frac{1}{2}$$';
  pipe.enqueue(Buffer.from(frame({content:math})+frame({},'stop',{completion_tokens:7})+done));
  pipe.close();
  assert.equal((await reply).content,parts.join(''));
  assert.deepEqual(parts,['**例题** 🧮',math]);
  assert.equal(usage.completion_tokens,7);
});

test('interleaved tool deltas reconstruct ordered calls without showing arguments',async t=>{
  const calls=[0,1].map(index=>({index,id:'id'+index,type:'function',function:{name:'read_selection',arguments:'{"n":'}}));
  const tails=[1,0].map(index=>({index,function:{arguments:index+'}'}}));
  transport(t,frame({tool_calls:calls})+frame({tool_calls:tails})+frame({},'tool_calls')+done);
  const result=await deepseek({messages:[],onDelta:assert.fail});
  assert.deepEqual(result.tool_calls.map(call=>[call.id,JSON.parse(call.function.arguments).n]),[['id0',0],['id1',1]]);
});

test('a missing stream terminator prevents execution of even a complete-looking write',async t=>{
  const call={index:0,type:'function',id:'1',function:{name:'create_book',arguments:'{"name":"例题"}'}};
  transport(t,frame({tool_calls:[call]})+frame({},'tool_calls'));
  let approvals=0;
  await assert.rejects(runAgent({prompt:'新建例题'},{directory:':memory:',onDelta:()=>{},approve:()=>{approvals++;return false;}}),/未完整返回/);
  assert.equal(approvals,0);
});

test('only final composition streams, with previews reset on transport retry and failed review',async()=>{
  const updates=[];
  let calls=0,checks=0;
  const model=async({messages,onDelta})=>{
    if (messages[0].content.includes('任务规划器')) {
      assert.equal(onDelta,undefined);
      return {content:JSON.stringify({steps:[{title:'整理',kind:'compose'},{title:'答复',kind:'compose'}]})};
    }
    if (messages[0].content.includes('交付核验员')) {
      assert.equal(onDelta,undefined);
      return {content:JSON.stringify({ok:++checks===2})};
    }
    if (messages.at(-1).content.includes('当前步骤 1')) {
      assert.equal(onDelta,undefined);
      return {content:'内部结果'};
    }
    calls++;
    onDelta('第'+calls+'版');
    if (calls===1) throw Error('连接失败');
    return {content:'第'+calls+'版'};
  };
  const result=await runTask({prompt:'总结'},{model,directory:':memory:',onDelta:text=>updates.push(text)});
  assert.equal(result.answer,'第3版');
  assert.deepEqual(updates,['第1版',null,'第2版',null,'第3版']);
});
