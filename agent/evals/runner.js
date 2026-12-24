// Deterministic offline transport by default. The optional live run still uses
// only synthetic notes, an isolated database and a strict in-memory write target.
import { readFile,mkdtemp,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runTask } from '../scheduler.js';

const cases=JSON.parse(await readFile(new URL('./cases.json',import.meta.url)));
const live=process.argv.includes('--live');
function transport(c) {
  return async({messages,tools})=>{
    if (!tools.length) {
      if (messages[0].content.includes('核验员')) return {content:'{"ok":true}'};
      const step=c.args.body?{kind:'action',tool:c.tool}:{kind:'read'};
      return {content:JSON.stringify({steps:[{...step,title:c.prompt},{kind:'compose',title:'汇总'}]})};
    }
    const last=messages.at(-1);
    if(last.role==='tool') return {content:last.content};
    if(last.content.includes('当前步骤 2')) return {content:last.content.split('上游结果').at(-1)};
    return {tool_calls:[{type:'function',id:'eval',function:{name:c.tool,arguments:JSON.stringify(c.args)}}]};
  };
}
const rows=[];
for(const c of cases) {
  const directory=await mkdtemp(join(tmpdir(),'zhixu-eval-'));
  const original='复习代号是星河37。';
  const note={id:'note',name:'测试课本',body:original,revision:1,parent:null,kind:'note'};
  let writes=0,denied=0;
  const api=async(method,args)=>{
    if (method==='list') return {items:[structuredClone(note)]};
    if (method!=='save'||args.id!==note.id||args.revision!==note.revision) throw Error('仅允许测试笔记');
    writes++;
    note.body=args.body;note.revision++;
    return structuredClone(note);
  };
  try {
    const result=await runTask({prompt:c.prompt,selections:[{source:'合成公式',text:'$$\\frac{a}{b}$$'}]},
      {api,directory,limits:{requests:16},model:live?undefined:transport(c),
       approve:action=>{if(c.deny) denied++;return !!c.append && action.name==='append_document';}});
    const status=await runTask({},{directory,command:'status',taskId:result.task.id});
    const success=c.deny ? denied>0 && result.task.state==='paused' :
      result.task.state==='done' && status.events.some(e=>e.type==='tool'&&e.name===c.tool&&e.status==='ok');
    const accurate=c.deny ? note.body===original && !writes :
      result.answer.includes(c.expect) && (c.append?note.body===original+'完成' && writes===1:!writes);
    rows.push({case:c.name,success,accurate,ms:result.task.elapsedMs,requests:result.task.usage.requests});
  } finally { await rm(directory,{recursive:true,force:true}); }
}
const rate=key=>rows.filter(r=>r[key]).length/rows.length;
console.log(JSON.stringify({mode:live?'live':'offline',rows,completionRate:rate('success'),accuracy:rate('accurate')},null,2));
if(rows.some(r=>!r.success||!r.accurate)) process.exitCode=1;
