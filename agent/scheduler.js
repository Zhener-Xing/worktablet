import { createHash } from 'node:crypto';
import { runAgent } from './loop.js';
import { context } from './context.js';
import { deepseek,transcribe } from './models.js';
import { Tasks,summary,describe } from './tasks.js';
import { plan,guide,stepInput } from './planner.js';
import { limits,configuredLimits,metered } from './budget.js';
import { verifyEffect,verifyStep,review } from './verifier.js';

const truncate=(s,n)=>s.length<=n?s:s.slice(0,n)+'…（已截断）';
const publicStep=({id,state,title,tool,depends,attempts,receipt,pendingWrite})=>({id,state,title,tool,depends,attempts,receipt,pendingWrite});

export async function runTask(input,options={}) {
  const {directory,command='start',taskId,skill='auto',signal,progress,onTask}=options;
  const tasks=new Tasks(directory);
  try {
    if (command==='list') {
      const items=tasks.list();
      return {tasks:items,answer:items.map(t=>t.id+'  '+t.state+'  '+t.completed+'/'+t.total+'  '+t.title).join('\n')||'还没有长任务'};
    }
    if (command==='status') {
      const t=tasks.get(taskId);
      return {task:summary(t),plan:t.steps.map(publicStep),events:t.events,answer:describe(t)};
    }
    if (command==='remove') return {...tasks.remove(taskId),answer:'本机任务和执行记录已删除'};
    if (command==='confirm-applied') return {task:tasks.confirmApplied(taskId),answer:'已记录人工核对结果。继续任务时将跳过该操作。'};
    if (['pause','cancel'].includes(command)) {
      const task=tasks.request(taskId,command==='cancel'?'cancelled':'paused');
      return {task,answer:task.requested?'已发送控制请求':'任务状态 '+task.state};
    }
    if (!['start','resume'].includes(command)) throw Error('任务指令无效');
    let id=taskId;
    if (command==='start') {
      if (input.image || input.localPDF) throw Error('请先单独导入图片或 PDF，再开始长任务');
      context(input);
      guide(skill);
      const {prompt,history,selections,currentDocument}=input;
      id=tasks.create({prompt,history:history?.slice(-6),selections,currentDocument},skill,configuredLimits(directory,options.limits)).id;
    }
    const revised=command==='resume' && options.limits ? limits({...tasks.get(id).limits,...options.limits}) : null;
    const task=tasks.claim(id);
    if (revised) task.limits=revised;
    const started=Date.now(),elapsed=task.elapsedMs;
    const stop=new AbortController();
    const combined=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
    const checkpoint=(release=false)=>{
      task.elapsedMs=elapsed+Date.now()-started;
      tasks.save(task,release);
    };
    const event=(type,fields={})=>{
      task.events.push({type,at:Date.now(),...fields});
      checkpoint();
    };
    const poll=()=>{
      if (tasks.control(id) || elapsed+Date.now()-started>=task.limits.minutes*60000) stop.abort();
    };
    const check=()=>{poll();combined.throwIfAborted();};
    const timer=setInterval(poll,350).unref();
    const notify=()=>{
      const data=summary(task);
      onTask?.({...data,steps:task.steps.map(({id,title,state})=>({id,title,state}))});
      progress?.('任务 '+data.completed+'/'+data.total+' · '+(data.active || '正在规划'));
    };
    const meter=metered(task,options.model??deepseek,options.vision??transcribe,checkpoint,event,check);

    async function runStep(step) {
      check();
      if (step.receipt) {
        step.output='此前已确认操作，结果 '+step.receipt;
        step.state='done';
        event('recovered',{step:step.id});
        return;
      }
      step.state='running';
      notify();
      const policy={
        action:step.tool,
        committed:()=>!!(step.pendingWrite || step.receipt || step.denied),
        denied(name){step.denied=true;event('denied',{step:step.id,name});},
        begin(action) {
          check();
          if (step.pendingWrite || step.receipt || step.denied) throw Error('此步操作已提交或被拒绝');
          const key=createHash('sha256').update(action.name+JSON.stringify(action.args,Object.keys(action.args).sort())).digest('hex');
          if (task.steps.some(s=>s.effectKey===key && s.receipt)) throw Error('任务已执行相同操作，已阻止重复提交');
          step.effectKey=key;
          const {id,ids,parent,name,revision,undoId}=action.args;
          step.pendingWrite={name:action.name,id,ids,parent,title:name,revision,undoId};
          event('submitting',{step:step.id,name:action.name});
        },
        async commit(action,result,entry,api) {
          if (entry.status==='partial') throw Error('只完成了部分操作');
          await verifyEffect(action,result,api);
          step.receipt=truncate(JSON.stringify(result),4000);
          delete step.pendingWrite;
          event('verified',{step:step.id,name:action.name});
        },
        failed(name,partial,notSubmitted) {
          if (notSubmitted || ['index_documents','navigate_page','open_document'].includes(name)) delete step.pendingWrite;
          if (step.pendingWrite && partial?.createdId) step.pendingWrite.createdId=partial.createdId;
          event('unverified',{step:step.id,name});
        },
        record(entry){event('tool',{step:step.id,...entry});}
      };
      let repair='';
      // Only the final compose step writes to the user's answer. Planner,
      // parallel workers and reviewer keep their own private responses.
      const onDelta = step.id === task.steps.length ? options.onDelta : undefined;
      delete step.denied;
      for (let attempt=0;attempt<2;attempt++) {
        check();
        step.attempts++;
        event(attempt?'replan':'step',{step:step.id});
        const result=await runAgent(stepInput(task,step,repair),{
          api:options.api,approve:options.approve,workspace:options.workspace,engine:options.engine,
          directory,exportDir:options.exportDir,signal:combined,policy,onDelta,...meter,
          maxSteps:8,maxCalls:12,progress:text=>{if(step.kind==='action') progress?.('第 '+step.id+' 步 · '+text);}
        });
        if (step.pendingWrite) throw Error('已提交操作的结果待核对');
        if (step.denied) throw Error('操作未获授权，已暂停');
        repair=verifyStep(step,result);
        if (!repair && step.id===task.steps.length) {
          progress?.('正在核对最终回答…');
          repair=await review(task,result.answer,meter.model,combined);
          event('review',{step:step.id,ok:!repair});
        }
        if (!repair) {
          step.output=truncate(result.answer,32000);
          step.state='done';
          event('completed',{step:step.id});
          return;
        }
        onDelta?.(null);
        if (step.receipt) break;
      }
      throw Error(repair);
    }
    try {
      check();
      event(command);
      notify();
      if (!task.steps.length) {
        task.steps=await plan(task.input,task.skill,meter.model,combined);
        event('planned',{count:task.steps.length});
      }
      while (task.steps.some(s=>s.state!=='done')) {
        check();
        const ready=task.steps.filter(s=>s.state!=='done' && s.depends.every(n=>task.steps[n-1].state==='done'));
        if (!ready.length) throw Error('找不到可执行的步骤');
        // Only independent read workers run together. Approvals on a duplex
        // bridge must always be serialized, even for full-library reads.
        const batch=ready[0].kind==='read'?ready.filter(s=>s.kind==='read').slice(0,2):[ready[0]];
        const results=await Promise.allSettled(batch.map(runStep));
        const failed=results.find(r=>r.status==='rejected');
        if (failed) throw failed.reason;
      }
      check();
      task.state='done';
    } catch(error) {
      const request=tasks.control(id);
      const uncertain=task.steps.some(s=>s.pendingWrite);
      task.state=request==='cancelled'?'cancelled':uncertain?'review':
        combined.aborted||task.steps.some(s=>s.denied)?'paused':'failed';
      task.reason=uncertain?'操作结果未确认，请手动核对，不会自动重试。':
        combined.aborted?(request==='cancelled'?'已取消':'任务已暂停或达到时间上限'):error.message;
      for (const s of task.steps) if (s.state==='running') s.state=s.pendingWrite?'review':'pending';
    } finally {
      clearInterval(timer);
      task.events.push({type:task.state,at:Date.now()});
      checkpoint(true);
    }
    return {task:summary(task),plan:task.steps.map(publicStep),answer:task.state==='done'?task.steps.at(-1).output:describe(task)};
  } finally {tasks.close();}
}
