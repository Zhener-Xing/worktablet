import cloud from '../daily/tools/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent as run } from './loop.js';
const runAgent = (input,options)=>run(input,{...options,directory:':memory:'});
import { definitions } from './tools.js';
import { context, toolMessage } from './context.js';
import { deepseek, transcribe } from './models.js';

const input = {prompt:'整理数学笔记'};
const call = (id,name,args) => ({type:'function',id,function:{name,arguments:JSON.stringify(args)}});
const calls = (...tool_calls) => ({tool_calls});
const done = {content:'完成'};
const sequence = (...steps) => async req => {
  const step = steps.shift();
  assert.ok(step,'unexpected extra model request');
  return typeof step === 'function' ? step(req) : step;
};
const latex = String.raw`$$\frac{x^2}{\sqrt{y}}$$`;
function fixture() {
  const events = [];
  const items = [{id:'A',name:'数学',kind:'note',parent:null,body:latex,revision:1},
    {id:'P',name:'题目.pdf',kind:'file',parent:'A',size:1,revision:1}];
  const api = async (action,args) => {
    events.push({action,...args});
    if (action === 'list') return {items,cabinets:[{id:'c',name:'课程'}],chunkSize:4};
    if (action === 'create') {
      const item = {...args,id:'B',shelf:1,revision:1};
      items.push(item);
      return item;
    }
    if (action === 'save') return {revision:2};
    if (action === 'move') return {...items[1],parent:args.parent,revision:2};
    if (['shelf','fileBooks'].includes(action)) return {};
    throw Error('unexpected API ' + action);
  };
  return {api,events};
}

test('registered schemas, tool call IDs, content and sequential results', async () => {
  assert.deepEqual(definitions.map(t => t.function.name).sort(),
    ['append_document','create_book','create_chapter','download_files','export_document','forget_index',
      'get_documents','get_workspace','index_documents','library','memory','move_document','navigate_page',
      'open_document','read_index','read_selection','search_index','shelve_books','undo_action','update_document']);
  const {events,api} = fixture();
  const result = await runAgent(input,{api,model:sequence(
    calls(call('a','library',{action:'search',query:'数学'})),
    ({messages}) => {
      assert.equal(messages.at(-1).tool_call_id,'a');
      const {books} = JSON.parse(messages.at(-1).content);
      return calls(call('b','get_documents',{ids:[books[0].id,'P']}));
    },
    ({messages}) => {
      assert.equal(messages.at(-1).tool_call_id,'b');
      assert.equal(messages.at(-2).role,'assistant');
      const {documents} = JSON.parse(messages.at(-1).content);
      return {content:documents[0].body};
    }
  )});
  assert.equal(result.answer,latex);
  assert.equal(result.steps,3);
  assert.deepEqual(events.map(e => e.action),['list','list']);
});

test('default permissions block writes, full-library reads and local downloads', async () => {
  const {events,api} = fixture();
  const result = await runAgent(input,{api,model:sequence(calls(
    call('a','get_documents',{all:true}),call('b','download_files',{ids:['P']}),
    call('c','get_documents',{ids:['P'],download:true}),
    call('d','library',{action:'classify',ids:['A'],cabinet:null})),
    ({messages}) => {
      for (const message of messages.slice(-4)) assert.ok(JSON.parse(message.content).denied);
      return done;
    }
  )});
  assert.deepEqual(events,[]);
  assert.equal(result.trace.length,4);
});

test('approved writes execute through the real scripts, repeated creates execute once', async () => {
  const {api,events} = fixture();
  const approvals = [];
  await runAgent(input,{api,approve:({name,permissions}) => {
    assert.deepEqual(permissions,['write']); approvals.push(name); return true;
  },model:sequence(calls(
    call('a','create_book',{name:'复习',body:latex}),
    call('b','create_book',{body:latex,name:'复习'}),
    call('c','library',{action:'classify',ids:['B'],cabinet:'课程'}),
    call('d','shelve_books',{ids:['B']}),
    call('e','move_document',{id:'P',parent:'B',revision:1})
  ),done)});
  assert.deepEqual(approvals,['create_book','library','shelve_books','move_document']);
  assert.equal(events.filter(r => r.action === 'create').length,1);
  assert.equal(events.find(r => r.action === 'save').body,latex);
  assert.equal(events.at(-1).parent,'B');
});

test('intervening writes invalidate stale shelf results without duplicating created books', async () => {
  const {api,events} = fixture();
  const shelf = (id,value) => call(id,'shelve_books',{ids:['A'],shelf:value});
  await runAgent(input,{api,approve:()=>true,model:sequence(calls(
    call('a','create_book',{name:'复习'}),shelf('b',true),shelf('c',false),shelf('d',true),
    call('e','create_book',{name:'复习'})
  ),done)});
  assert.deepEqual(events.filter(e=>e.action==='shelf' && e.ids.includes('A')).map(e=>e.value),[true,false,true]);
  assert.equal(events.filter(e=>e.action==='create').length,1);
});

test('partial creation prevents subsequent write attempts and preserves createdId', async () => {
  const {api,events} = fixture();
  const run = await runAgent(input,{api:(action,args) => {
    if (action === 'save') throw Error('模拟中断');
    return api(action,args);
  },approve:()=>true, model:sequence(calls(call('a','create_book',{name:'复习',body:'正文'})),
    ({messages}) => {
      assert.equal(JSON.parse(messages.at(-1).content).createdId,'B');
      return calls(call('b','create_book',{name:'复习二'}));
    },done)});
  assert.equal(run.trace[0].createdId,'B');
  assert.equal(events.filter(e => e.action === 'create').length,1);
});

test('unknown tools, broken JSON, unexpected properties and attempts to override policy fail closed', async () => {
  const {api,events} = fixture();
  await runAgent(input,{api,model:sequence(calls(
    call('1','__proto__',{}),call('2','constructor',{}),call('3','library',{action:'search',allow:true}),
    call('4','create_book',{name:'book',shelf:'false'}),
    {id:'5',type:'function',function:{name:'library',arguments:'{'}}
  ),({messages}) => {
    for (const m of messages.slice(-5)) assert.ok(JSON.parse(m.content).error);
    return done;
  })});
  assert.deepEqual(events,[]);
});

test('budgets, duplicate IDs and cancellation stop execution before mutation', async () => {
  const {api,events} = fixture();
  const create = call('a','create_book',{name:'X'});
  const params = {api,approve:()=>true,model:async()=>calls(create)};
  await assert.rejects(runAgent(input,{...params,maxSteps:1}),/上限/);
  await assert.rejects(runAgent(input,{...params,maxCalls:0}),/上限/);
  await assert.rejects(runAgent(input,{...params,model:sequence(calls(create,create))}),/重复/);
  const abort = new AbortController();
  await assert.rejects(runAgent(input,{...params,signal:abort.signal,approve:()=>{abort.abort();return true;}}),/取消/);
  assert.deepEqual(events,[]);
});

test('image-only passes exact LaTeX through without a language model round trip', async () => {
  const image = Buffer.from('fixture');
  const result = await runAgent({image},{vision:async()=>latex,model:assert.fail});
  assert.equal(result.answer,latex);
  assert.equal(result.steps,0);
  const messages = context({...input,history:[{question:'问',answer:'答'}],currentDocument:'试题'});
  assert.deepEqual(messages.map(m=>m.role),['system','user','assistant','user']);
  await runAgent({...input,image},{vision:async()=>latex,model:({messages})=>{
    assert.match(messages.at(-1).content,/frac/);
    assert.ok(!JSON.stringify(messages).includes('fixture'));
    return done;
  }});
  assert.ok(JSON.parse(toolMessage('a',{body:'文'.repeat(65536)}).content).truncated);
});

test('model adapters send only request data to the device gateway and never echo errors', async t => {
  const providers = [];
  t.mock.method(cloud,'modelRequest',async (provider,payload) => {
    providers.push(provider);
    if (provider==='deepseek') {
      assert.deepEqual(Object.keys(payload).sort(),['messages','stream','tools']);
      return new Response('secret response',{status:401});
    }
    assert.deepEqual(Object.keys(payload).sort(),['image','prompt']);
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:latex}]}]});
  });
  await assert.rejects(deepseek({messages:[],tools:[]}),e=>e.message.includes('401') && !e.message.includes('secret'));
  assert.equal(await transcribe(Buffer.from('89504e470d0a1a0a','hex')),latex);
  assert.deepEqual(providers,['deepseek','doubao']);
});
