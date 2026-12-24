import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,readFile,readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent } from './loop.js';
import { runTask } from './scheduler.js';
import { validatePlan } from './planner.js';
import { Tasks } from './tasks.js';
import { compact } from './context.js';

const message=content=>({content});
const call=(name,params)=>({tool_calls:[{id:crypto.randomUUID(),type:'function',function:{name,arguments:JSON.stringify(params)}}]});
const query={prompt:'整理资料',selections:[{text:'分式 $x$',source:'原文'}]};
async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'zhixu-phase3-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const items=[{id:'n',name:'笔记',body:'原文',kind:'note',revision:1,parent:null}];
  const writes=[];
  const api=async(method,args)=>{
    if (method==='list') return {items:structuredClone(items)};
    writes.push(method);
    if (method==='create') {
      const row={...args,id:'c'+items.length,body:'',revision:1,shelf:1};
      items.push(row);
      return structuredClone(row);
    }
    if(method==='save'){
      const row=items.find(n=>n.id===args.id);
      assert.equal(args.revision,row.revision);
      row.body=args.body;row.revision++;
      return structuredClone(row);
    }
    throw Error('unexpected '+method);
  };
  const opts={directory,api,exportDir:directory,approve:()=>true};
  const invoke=async(name,params={},options={})=>{
    const model=async({messages})=>messages.at(-1).role==='tool'?message(messages.at(-1).content):call(name,params);
    return JSON.parse((await runAgent(query,{...opts,...options,model})).answer);
  };
  return {invoke,opts,writes,items};
}

test('versioned edits, append, undo across sessions and conflict safety',async t=>{
  const {items,invoke,writes}=await fixture(t);
  const update=await invoke('update_document',{id:'n',revision:1,body:'新内容'});
  assert.ok(update.verified && update.undoId);
  const append=await invoke('append_document',{id:'n',revision:2,body:'\n$x$'});
  assert.equal(items[0].body,'新内容\n$x$');
  assert.ok((await invoke('undo_action',{undoId:append.undoId})).verified);
  assert.equal(items[0].body,'新内容');
  assert.ok((await invoke('undo_action',{})).verified);
  assert.equal(items[0].body,'原文');
  assert.match((await invoke('append_document',{id:'n',revision:1,body:'错误'})).error,/版本/);
  const edit=await invoke('append_document',{id:'n',revision:5,body:'最后一行'});
  items[0].revision++;
  items[0].body='用户后来改的';
  assert.match((await invoke('undo_action',{undoId:edit.undoId})).error,/新版本/);
  assert.equal(items[0].body,'用户后来改的');
  assert.equal(writes.length,5);
});
test('chapter, recursive export, selection and host-approved UI commands',async t=>{
  const {invoke,items,opts}=await fixture(t);
  const args={name:'章节',parent:'n',body:'$$a^2$$'};
  const chapter=await invoke('create_chapter',args);
  assert.ok(chapter.verified);
  assert.equal(items[1].parent,'n');
  assert.match((await invoke('create_chapter',args)).error,/同名/);
  const file=await invoke('export_document',{id:'n',recursive:true,format:'markdown'});
  assert.equal(await readFile(file.path,'utf8'),'# 笔记\n\n原文\n\n## 章节\n\n$$a^2$$\n');
  assert.deepEqual((await invoke('read_selection')).selections,query.selections);
  const events=[];
  opts.workspace=async(method,args)=>{events.push(method);return {ok:true,...args};};
  await invoke('get_workspace');
  await invoke('open_document',{id:'n'});
  await invoke('navigate_page',{page:3});
  assert.deepEqual(events,['get_workspace','open_document','navigate_page']);
  assert.ok((await invoke('navigate_page',{page:0})).error);
  assert.ok((await invoke('open_document',{id:'n'},{approve:()=>false})).denied);
  assert.ok((await invoke('export_document',{id:'n',format:'markdown'},{approve:()=>false})).denied);
  assert.equal((await readdir(opts.directory)).filter(f=>f.endsWith('.md')).length,1);
});
const plan=steps=>message(JSON.stringify({steps}));
const compose={kind:'compose',title:'回答'};
const read={kind:'read',title:'查阅'};
const mutate={kind:'action',tool:'append_document',title:'追加'};
test('independent readers overlap, evidence flows into synthesis and metrics persist',async t=>{
  const {opts}=await fixture(t);
  let pending=0,peak=0;
  const model=async({messages,tools,onUsage})=>{
    onUsage({prompt_tokens:20,completion_tokens:10});
    const last=messages.at(-1);
    if(messages[0].content.includes('交付核验员')) return message('{"ok":true}');
    if (!tools.length) return plan([read,read,compose]);
    if (last.role==='tool') return message('材料齐全');
    if (last.content.includes('当前步骤 3')) {
      assert.ok(last.content.includes('材料齐全'));
      return message('最终结论');
    }
    peak=Math.max(peak,++pending);
    await new Promise(done=>setTimeout(done,30));pending--;
    return call('read_selection',{});
  };
  const result=await runTask(query,{...opts,model,skill:'study-notes',limits:{rates:{input:1,output:2,page:0}}});
  assert.equal(result.answer,'最终结论');assert.equal(peak,2);
  const status=await runTask({},{...opts,taskId:result.task.id,command:'status'});
  assert.equal(status.task.state,'done');
  assert.equal(status.task.usage.input,140);assert.ok(status.task.usage.cost>0);
  assert.ok(status.events.some(e=>e.type==='tool'));
  assert.equal(status.plan.length,3);
  await assert.rejects(runTask({},{...opts,taskId:result.task.id,command:'resume'}),/结束/);
});
test('pause after confirmed write, resume in another session without duplicating it',async t=>{
  const {opts,writes}=await fixture(t);
  const signal=new AbortController();
  const model=async({messages,tools})=>{
    if (!tools.length) return plan([mutate,compose]);
    if(messages.at(-1).role==='tool'){signal.abort();return message('已追加');}
    return call('append_document',{id:'n',body:'test',revision:1});
  };
  const result=await runTask(query,{...opts,model,signal:signal.signal});
  assert.equal(result.task.state,'paused');
  const resumed=await runTask({},{...opts,command:'resume',taskId:result.task.id,model:async({tools})=>message(tools.length?'恢复完成':'{"ok":true}')});
  assert.equal(resumed.task.state,'done');
  assert.deepEqual(writes,['save']);
});
test('unverified writes require review and no automatic re-submission',async t=>{
  const {opts,writes}=await fixture(t);
  const api=async(method,args)=>{
    const data=await opts.api(method,args);
    if (method==='save') throw Error('连接在写入后中断');
    return data;
  };
  const result=await runTask(query,{...opts,api,model:async({tools,messages})=>!tools.length?plan([mutate]):
    messages.at(-1).role==='tool'?message('写入成功'):call('append_document',{id:'n',revision:1,body:'新'})});
  assert.equal(result.task.state,'review');
  await assert.rejects(runTask({},{...opts,command:'resume',taskId:result.task.id}),/确认/);
  assert.deepEqual(writes,['save']);
});
test('read-only worker cannot modify the library, replans and retries transient model requests',async t=>{
  const {opts,writes}=await fixture(t);
  let transient=true;
  const model=async({messages,tools})=>{
    if(transient){transient=false;throw Error('HTTP 503');}
    if(messages[0].content.includes('交付核验员')) return message('{"ok":true}');
    if(!tools.length)return plan([read,compose]);
    const last=messages.at(-1);
    if(last.role==='tool'||last.content.includes('当前步骤 2'))return message('完成');
    return last.content.includes('上一轮')?call('get_documents',{ids:['n']}):call('create_book',{name:'违规'});
  };
  const result=await runTask(query,{...opts,model});
  assert.equal(result.task.state,'done');
  assert.equal(result.plan[0].attempts,2);
  assert.deepEqual(writes,[]);
});
test('task lock, cancellation, invalid dependencies, budget and context controls',async t=>{
  const {opts}=await fixture(t);
  assert.throws(()=>validatePlan({steps:[{...read,depends:[1]}]}));
  const result=await runTask(query,{...opts,limits:{tokens:5},model:assert.fail});
  assert.equal(result.task.state,'failed');
  const db=new Tasks(opts.directory);
  try {
    const id=result.task.id;
    const task=db.claim(id);
    assert.throws(()=>db.claim(id),/运行/);
    db.request(id,'cancelled');
    assert.equal(db.control(id),'cancelled');
    task.state='cancelled';db.save(task,true);
    assert.equal(db.list()[0].state,'cancelled');
    db.remove(id);
    assert.equal(db.list().length,0);
  } finally {db.close();}
  const messages=[{role:'system',content:'a'},{role:'user',content:'b'},
    {role:'assistant',tool_calls:[{id:'call'}]},{role:'tool',tool_call_id:'call',content:'x'.repeat(9000)},
    {role:'assistant',tool_calls:[{id:'call2'}]},{role:'tool',tool_call_id:'call2',content:'y'}];
  compact(messages,600);
  assert.equal(messages[2].tool_calls[0].id,'call2');
  assert.equal(messages[3].tool_call_id,'call2');
});

test('review rejects unsupported claims, requests a revision and records the outcome',async t=>{
  const {opts}=await fixture(t);
  let reviews=0;
  const model=async({messages,tools})=>{
    if (messages[0].content.includes('交付核验员')) {
      reviews++;
      return message(JSON.stringify({ok:reviews===2,reason:'Note 没有页码'}));
    }
    if (!tools.length) return plan([compose]);
    return message(messages.at(-1).content.includes('Note 没有页码')?'书名和证据':'第 1 页');
  };
  const result=await runTask(query,{...opts,model});
  assert.equal(result.answer,'书名和证据');
  assert.equal(reviews,2);
});

test('host reconciliation is explicit, does not replay writes and leaves remaining steps paused',async t=>{
  const {opts}=await fixture(t);
  const db=new Tasks(opts.directory);
  try {
    const id=db.create(query,'auto',{requests:5,minutes:1,tokens:100000,visionPages:1}).id;
    const task=db.claim(id);
    task.steps=validatePlan({steps:[mutate,compose]});
    task.state='review';
    task.steps[0].pendingWrite={name:'append_document',id:'n'};
    db.save(task,true);
    assert.throws(()=>db.claim(id),/未确认/);
    const confirmed=await runTask({},{...opts,command:'confirm-applied',taskId:id});
    assert.equal(confirmed.task.state,'paused');
    assert.equal(confirmed.task.completed,1);
    assert.throws(()=>db.confirmApplied(id),/等待核对/);
  } finally {db.close();}
});

test('explicit budget changes permit resuming a task, amount cap stops the first call',async t=>{
  const {opts}=await fixture(t);
  const failed=await runTask(query,{...opts,limits:{rates:{input:10,output:10,page:1},yuan:0.001},model:assert.fail});
  assert.equal(failed.task.usage.requests,0);
  assert.equal(failed.task.state,'failed');
  const model=async({messages,tools})=>tools.length?message('已汇总'):
    messages[0].content.includes('交付核验员')?message('{"ok":true}'):plan([compose]);
  const resumed=await runTask({},{...opts,model,limits:{yuan:5},command:'resume',taskId:failed.task.id});
  assert.equal(resumed.task.state,'done');
  assert.ok(resumed.task.usage.cost>0);
});

test('chained undo respects every predecessor after more than two changes',async t=>{
  const {items,invoke}=await fixture(t);
  for (const body of ['1','2','3','4']) {
    const result=await invoke('append_document',{id:'n',revision:items[0].revision,body});
    assert.ok(result.verified);
  }
  for (const expected of ['原文123','原文12','原文1','原文']) {
    assert.ok((await invoke('undo_action')).verified);
    assert.equal(items[0].body,expected);
  }
});
