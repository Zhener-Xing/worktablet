import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,stat,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runAgent} from './loop.js';
import {Knowledge} from './knowledge.js';

const embed = async texts=>texts.map(text=>({
  model:'mock',vector:Buffer.from(new Float32Array(/车辆|汽车|轿车/.test(text) ? [1,0] : [0,1]).buffer)
}));
const engine = {
  embed,
  extract:async()=>[{page:1,text:'大海',scan:false},{page:2,text:'',scan:true},
    {page:3,text:'',scan:false},{page:4,text:'汽车的维修',scan:false}],
  render:async(_,n)=>{assert.equal(n,2);return Buffer.from('image');}
};
const latex = String.raw`$$\frac{x^2+1}{y}$$`;
const command = (name,args)=>({type:'function',id:crypto.randomUUID(),function:{name,arguments:JSON.stringify(args)}});
const modelFor = (...calls)=>async ({messages})=>{
  if (messages.at(-1).role!=='tool') return {tool_calls:calls};
  return {content:JSON.stringify(messages.slice(-calls.length).map(m=>JSON.parse(m.content)))};
};
async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'zhixu-test-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const pdfPath = join(directory,'demo.pdf');
  await writeFile(pdfPath,'fixture');
  const options = {engine,directory,approve:()=>true,vision:async()=>latex};
  const tools = async (...calls)=>JSON.parse((await runAgent({prompt:'执行测试'},{...options,model:modelFor(...calls)})).answer);
  return {options,pdfPath,tools};
}
test('explicit long-term preferences and facts survive restarts, replace and forget by id',async t=>{
  const {options,tools}=await fixture(t);
  const [pref,fact]=await tools(command('memory',{action:'save',kind:'preference',text:'请先给出例子'}),
    command('memory',{action:'save',text:'汽车是蓝色的'}));
  assert.ok(pref.id && fact.id);
  assert.equal((await stat(join(options.directory,'index.sqlite'))).mode & 0o777,0o600);
  const ask=async prompt=>(await runAgent({prompt},{...options,model:async({messages})=>({content:messages.at(-1).content})})).answer;
  assert.match(await ask('车辆是什么颜色'),/汽车是蓝色的/);
  const other=await ask('介绍海洋');
  assert.match(other,/请先给出例子/);
  assert.doesNotMatch(other,/汽车是蓝色的/);
  await tools(command('memory',{action:'save',id:fact.id,text:'汽车是红色的'}));
  const [found,deleted]=await tools(command('memory',{action:'search',query:'轿车'}),command('memory',{action:'forget',id:pref.id}));
  assert.equal(found.memories[0].text,'汽车是红色的');
  assert.equal(deleted.removed,1);
  assert.doesNotMatch(await ask('介绍海洋'),/先给出例子/);
  assert.equal((await tools(command('memory',{action:'list'})))[0].total,1);
});

test('memory, indexing, whole library and deletion are host gated; local paths are never model tools',async t=>{
  const {options,tools}=await fixture(t);
  const requests=[];
  options.approve=action=>{requests.push(action);return false;};
  for(const [name,args,permissions] of [
    ['memory',{action:'save',text:'私密信息'},['memory']],
    ['memory',{action:'forget',id:'a'},['memory']],
    ['index_documents',{all:true},['index','all']],
    ['forget_index',{id:'b'},['index']]
  ]) {
    assert.equal((await tools(command(name,args)))[0].denied,true);
    assert.deepEqual(requests.at(-1).permissions,permissions);
  }
  assert.match((await tools(command('index_documents',{path:'/tmp/file.pdf'})))[0].error,/未知参数/);
  assert.match((await tools(command('read_index',{id:'a',page:0})))[0].error,/范围/);
  assert.equal((await tools(command('memory',{action:'list'})))[0].total,0);
});

test('local PDF processes every page, declines uploads, resumes scans, returns TeX, caches and removes',async t=>{
  const {options,pdfPath,tools}=await fixture(t);
  let uploads=0;
  const parse=()=>runAgent({},{...options,pdfPath,model:assert.fail});
  options.approve=action=>{
    assert.deepEqual(action.permissions,['vision']);
    assert.deepEqual(action.args.pages,[2]);
    return false;
  };
  options.vision=async image=>{uploads++;assert.equal(image.toString(),'image');return latex;};
  const {source:{id,pending,pages}}=await parse();
  assert.equal(pages,4);
  assert.deepEqual(pending,[2]);assert.equal(uploads,0);
  options.approve=()=>true;
  assert.deepEqual((await parse()).source.pending,[]);
  assert.equal((await parse()).source.cached,true);
  assert.equal(uploads,1);
  const [hit,scan,blank]=await tools(command('search_index',{query:'轿车',ids:[id]}),
    command('read_index',{id,page:2}),command('read_index',{id,page:3}));
  assert.equal(hit.matches[0].page,4);assert.ok(hit.matches[0].semantic);
  assert.equal(scan.text,latex);assert.equal(blank.mode,'blank');
  await writeFile(pdfPath,'revision 2');
  options.vision=async()=>{throw Error('中断');};
  assert.deepEqual((await parse()).source.pending,[2]);
  assert.equal((await tools(command('forget_index',{id})))[0].removed,1);
  assert.equal((await tools(command('search_index',{})))[0].total,0);
  assert.ok((await stat(pdfPath)).isFile());
});

test('library indexing uses confirmed downloads and isolates failures, reuses revisions and retains page tails',async t=>{
  const {tools,options}=await fixture(t);
  const items=[
    {id:'A',kind:'note',parent:null,name:'教材',body:'海'.repeat(6050)+'完毕',revision:1},
    {id:'B',kind:'file',parent:'A',name:'教材.pdf',size:3,revision:1},
    {id:'C',kind:'file',parent:'A',name:'损坏.pdf',size:4,revision:1}
  ];
  let reads=0;
  options.api=async action=>{
    if(action==='list') return {items,chunkSize:10};
    assert.equal(action,'read'); reads++;
    return {data:Buffer.from('pdf').toString('base64')};
  };
  const [result]=await tools(command('index_documents',{ids:['A'],recursive:true}));
  assert.deepEqual(result.indexed.map(x=>x.id),['A','B']);
  assert.equal(result.errors[0].id,'C');
  const [current,part,rest]=await tools(command('index_documents',{ids:['A','B']}),
    command('read_index',{id:'A'}),command('read_index',{id:'A',offset:6000}));
  assert.ok(current.indexed.every(s=>s.cached));
  assert.equal(reads,2);assert.equal(part.nextOffset,6000);assert.match(rest.text,/完毕$/);
  items[0].body='汽车新版本';
  await tools(command('index_documents',{ids:['A']}));
  const [updated]=await tools(command('read_index',{id:'A'}));
  assert.equal(updated.text,items[0].body);
});

test('cancellation during reindex leaves the last committed version available',async t=>{
  const {options,pdfPath,tools}=await fixture(t);
  const {source}=await runAgent({},{...options,pdfPath});
  const abort=new AbortController();
  await writeFile(pdfPath,'new version');
  await assert.rejects(runAgent({},{...options,pdfPath,signal:abort.signal,
    vision:async()=>{abort.abort();return '不应保存';}}),/取消/);
  const [read]=await tools(command('read_index',{id:source.id,page:2}));
  assert.equal(read.text,latex);
  assert.equal(read.source.version,source.version);
});

test('sparse fallback still locates an exact phrase when language assets are unavailable',async()=>{
  const k=new Knowledge({directory:':memory:',signal:new AbortController().signal,engine:{embed:async t=>t.map(()=>({}))}});
  try {
    await k.store.replace({id:'D',name:'数学',kind:'note',version:'1'},[{page:1,text:'数列的极限与导数',mode:'text'}]);
    const results=await k.store.search({query:'极限'});
    assert.equal(results.matches[0].id,'D');
    assert.equal(results.matches[0].semantic,false);
  } finally {k.close();}
});

test('wrapped Chinese terms and CJK radicals are searchable without rewriting original PDF text',async()=>{
  const seen=[];
  const k=new Knowledge({directory:':memory:',signal:new AbortController().signal,engine:{
    embed:async texts=>{seen.push(...texts);return texts.map(()=>({}));}
  }});
  try {
    const text='汽⻋保养。核\n对码 98125\n试验报告\n试验报告';
    await k.store.replace({id:'pdf',kind:'pdf',name:'示例',version:'1'},[{page:319,text,mode:'text'}]);
    assert.equal(seen[0],'汽车保养。核对码 98125\n试验报告');
    const {matches}=await k.store.search({query:'汽车保养'});
    assert.equal(matches[0].text,text);
    assert.equal(matches[0].page,319);
    assert.ok(matches[0].score>=0.6);
  } finally {k.close();}
});

test('full visual mode includes text pages only after consent and skips blank pages',async t=>{
  const {options,pdfPath}=await fixture(t);
  let pages;
  const sent=[];
  const result=await runAgent({},{...options,pdfPath,visionAll:true,
    approve:action=>{pages=action.args.pages;return true;},
    engine:{...engine,render:async(_,n)=>{sent.push(n);return Buffer.from('image');}}});
  assert.deepEqual(pages,[1,2,4]);
  assert.deepEqual(sent,pages);
  assert.equal(result.source.pending.length,0);
});
