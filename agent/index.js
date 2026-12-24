import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { runAgent } from './loop.js';
import { runTask } from './scheduler.js';

const send = obj => console.log(JSON.stringify(obj));
const cancel = new AbortController();
process.once('SIGINT', () => cancel.abort());
process.once('SIGTERM', () => cancel.abort());

async function desktop() {
  // Duplex JSON lines over private pipes. Authorization never comes from the model.
  const io = createInterface({input:process.stdin, crlfDelay:Infinity});
  const lines = io[Symbol.asyncIterator]();
  io.on('close', () => cancel.abort());
  try {
    const {value} = await lines.next();
    const input = JSON.parse(value);
    let queue=Promise.resolve();
    const exchange = (msg,signal)=>{
      const request = queue.then(async()=>{
        signal.throwIfAborted();
        const stop=()=>io.close();
        signal.addEventListener('abort',stop,{once:true});
        try {
          send(msg);
          const reply=await lines.next();
          if (reply.done) throw Error('桌面连接已关闭');
          return reply.value;
        } finally {signal.removeEventListener('abort',stop);}
      });
      queue=request.catch(()=>{});
      return request;
    };
    const opts={
      approve:async(action,signal)=>(await exchange({type:'confirm',...action},signal))==='allow',
      workspace:async(name,args,signal)=>JSON.parse(await exchange({type:'workspace',name,args},signal)),
      signal:cancel.signal,pdfPath:input.localPDF,visionAll:input.visionAll===true,
      onTask:task=>send({type:'task',task}),
      onDelta:text=>send(text === null ? {type:'reset'} : {type:'delta',text}),
      progress:text=>send({type:'progress',text})
    };
    let result = input.taskCommand ?
      await runTask(input,{...opts,command:input.taskCommand,taskId:input.taskId,skill:input.skill}) :
      await runAgent(input,{...opts,autoPlan:true});
    if (result.startSkill) {
      cancel.signal.throwIfAborted();
      result=await runTask(input,{...opts,command:'start',skill:result.startSkill});
    }
    send({type:'done',...result});
  } finally { io.close(); }
}

async function main() {
  const {values,positionals} = parseArgs({allowPositionals:true,options:{
    image:{type:'string'}, json:{type:'boolean'}, stdin:{type:'boolean'}, bridge:{type:'boolean'},
    pdf:{type:'string'}, refresh:{type:'boolean'}, 'vision-all':{type:'boolean'},
    'allow-index':{type:'boolean'}, 'allow-memory':{type:'boolean'}, 'allow-vision':{type:'boolean'},
    'allow-write':{type:'boolean'}, 'allow-download':{type:'boolean'}, 'allow-all':{type:'boolean'},
    plan:{type:'boolean'},skill:{type:'string'},tasks:{type:'boolean'},status:{type:'string'},
    resume:{type:'string'},pause:{type:'string'},cancel:{type:'string'},remove:{type:'string'},
    budget:{type:'string'},tool:{type:'string'},'confirm-applied':{type:'string'},
    help:{type:'boolean',short:'h'}
  }});
  if (values.help) {
    console.log('长任务 --plan [--skill 名称] [--budget JSON] 问题\n查询 --tasks 或 --status ID，管理 --resume、--pause、--cancel、--remove ID\n直接调用 --tool 名称 --stdin（标准输入为 JSON 参数）');
    console.log('node agent [--image 图片 | --pdf 文件 [--refresh] [--vision-all]] [问题] [--json] [--stdin]\n无问题时仅转写图片或建立 PDF 索引。--stdin 读取 JSON 任务。\n本次授权 --allow-write --allow-download --allow-all --allow-memory --allow-index --allow-vision');
    return;
  }
  if (values.bridge) return desktop();
  if (values.pdf && values.image) throw Error('请选择图片或 PDF 其中之一');
  if (!values.pdf && (values.refresh || values['vision-all'])) throw Error('请用 --pdf 指定文件');
  let input = {prompt:positionals.join(' ')};
  if (values.stdin) {
    if (positionals.length) throw Error('使用 --stdin 时请把问题写在 JSON 的 prompt 字段');
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const part of process.stdin) raw += part;
    try { input = JSON.parse(raw); } catch { throw Error('任务 JSON 无效'); }
  }
  if (values.image) input.image = await readFile(values.image);
  const approve = async ({name,args,permissions},signal) => {
    if (permissions.every(p => values['allow-' + p])) return true;
    if (values.stdin || !process.stdin.isTTY || !process.stderr.isTTY) return false;
    const io = createInterface({input:process.stdin,output:process.stderr});
    try {
      const reply = await io.question('允许执行 ' + name + ' ' + JSON.stringify(args) + '？[y/N] ',{signal});
      return /^y(es)?$/i.test(reply.trim());
    } finally { io.close(); }
  };
  const options={approve,signal:cancel.signal,pdfPath:values.pdf,
    refresh:values.refresh,visionAll:values['vision-all'],progress:text=>{if(process.stderr.isTTY) console.error(text);}};
  const commands=['tasks','status','resume','pause','cancel','remove','confirm-applied'].filter(k=>values[k]!==undefined);
  if (values.plan || values.skill) commands.push('start');
  if (values.tool) commands.push('tool');
  if (commands.length>1 || (commands.length && (values.pdf||values.image))) throw Error('请选择一种运行模式');
  const command=commands[0];
  if (command==='tool') {
    if (!values.stdin) throw Error('直接调用工具时请通过 --stdin 提供参数');
    const call={id:'direct',type:'function',function:{name:values.tool,arguments:JSON.stringify(input)}};
    const model=async({messages})=>messages.at(-1).role==='tool'?{content:messages.at(-1).content}:{tool_calls:[call]};
    const result=await runAgent({prompt:'直接执行指定的工具'},{...options,model});
    const value=JSON.parse(result.answer);
    send(value);
    if (value.error || value.errors?.length) process.exitCode=1;
    return;
  }
  const result=command ? await runTask(input,{...options,command:command==='tasks'?'list':command,
    taskId:values[command],skill:values.skill,limits:values.budget?JSON.parse(values.budget):undefined,
    onTask:task=>{if(process.stderr.isTTY)console.error('任务 '+task.id);}}) : await runAgent(input,options);
  if (['start','resume'].includes(command) && result.task?.state!=='done') process.exitCode=1;
  if (values.json) send(result);
  else console.log(result.answer);
}

main().catch(error => {
  const data = {type:'error',error:error.message,trace:error.trace ?? []};
  if (process.argv.includes('--bridge') || process.argv.includes('--json')) send(data);
  else console.error(data.error, data.trace.length ? JSON.stringify(data.trace) : '');
  process.exitCode = 1;
});
