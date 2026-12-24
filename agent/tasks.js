import { randomUUID } from 'node:crypto';
import { open, defaultDirectory } from './store.js';

export const terminal = new Set(['done','cancelled']);
export function summary(t) {
  const completed=t.steps.filter(s=>s.state==='done').length;
  const active=t.steps.filter(s=>s.state==='running').map(s=>s.title).join('、');
  return {id:t.id,state:t.state,title:t.input.prompt.slice(0,100),skill:t.skill,completed,total:t.steps.length,
    active,updated:t.updated,reason:t.reason,usage:t.usage,elapsedMs:t.elapsedMs};
}
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid,0); return true; } catch {return false;}
}

// One SQLite row per task. The owner guards against parallel resumes. Control
// requests have their own column so a checkpoint cannot overwrite a pause.
export class Tasks {
  constructor(directory=defaultDirectory) {
    this.db=open(directory);
    this.db.exec('CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,updated INTEGER,owner INTEGER,control TEXT,data TEXT)');
  }
  close(){this.db.close();}
  create(input,skill,limits) {
    const t={id:randomUUID(),updated:Date.now(),state:'pending',input,skill,limits,steps:[],events:[],
      elapsedMs:0,usage:{requests:0,input:0,output:0,estimated:0,visionPages:0,cost:null}};
    this.db.prepare('INSERT INTO tasks VALUES(?,?,NULL,NULL,?)').run(t.id,t.updated,JSON.stringify(t));
    return t;
  }
  get(id) {
    const row=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if (!row) throw Error('没有该任务');
    const task=JSON.parse(row.data);
    if (row.owner && !alive(row.owner)) {
      task.state=row.control==='cancelled'?'cancelled':task.steps.some(s=>s.pendingWrite)?'review':'paused';
      task.reason='上一次执行意外中断';
    }
    return task;
  }
  list() {
    return this.db.prepare('SELECT id FROM tasks ORDER BY updated DESC').all().map(({id})=>summary(this.get(id)));
  }
  lock(id,fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task=this.get(id);
      const {owner}=this.db.prepare('SELECT owner FROM tasks WHERE id=?').get(id);
      const result=fn(task,alive(owner));
      this.db.exec('COMMIT');
      return result;
    } catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  request(id,state) {
    return this.lock(id,(task,running)=>{
      if (terminal.has(task.state)) return summary(task);
      if (running) {
        this.db.prepare('UPDATE tasks SET control=? WHERE id=?').run(state,id);
        return {...summary(task),requested:state};
      }
      if (task.state==='review' && state!=='cancelled') throw Error('请先核对上次操作');
      task.state=state;
      this.db.prepare('UPDATE tasks SET data=?,owner=NULL,control=NULL WHERE id=?').run(JSON.stringify(task),id);
      return summary(task);
    });
  }
  confirmApplied(id) {
    return this.lock(id,(task,running)=>{
      const step=task.steps.find(s=>s.pendingWrite);
      if (running || task.state!=='review' || !step) throw Error('没有等待核对的操作');
      step.receipt=JSON.stringify({confirmedByUser:true,...step.pendingWrite});
      step.output='用户已手动核对并确认操作生效，不得再次提交。'+step.receipt;
      delete step.pendingWrite;
      step.state='done';
      task.state='paused';
      task.reason='已记录人工确认，可继续后续步骤。';
      task.updated=Date.now();
      task.events.push({type:'confirmedByUser',step:step.id,at:task.updated});
      this.db.prepare('UPDATE tasks SET data=?,updated=?,owner=NULL,control=NULL WHERE id=?').run(JSON.stringify(task),task.updated,id);
      return summary(task);
    });
  }
  claim(id) {
    return this.lock(id,(task,running)=>{
      if (running) throw Error('任务已在运行');
      if (terminal.has(task.state)) throw Error('已结束的任务不能重复执行');
      if (task.steps.some(s=>s.pendingWrite)) throw Error('有操作结果未确认，请先核对，不会重复提交');
      this.db.prepare('UPDATE tasks SET owner=?,control=NULL WHERE id=?').run(process.pid,id);
      task.state='running';
      delete task.reason;
      return task;
    });
  }
  control(id){return this.db.prepare('SELECT control FROM tasks WHERE id=?').get(id)?.control;}
  save(task,release=false) {
    task.updated=Date.now();
    const result=this.db.prepare('UPDATE tasks SET updated=?,data=?,owner=? WHERE id=? AND owner=?')
      .run(task.updated,JSON.stringify(task),release?null:process.pid,task.id,process.pid);
    if (!result.changes) throw Error('任务执行权已变更');
  }
  remove(id) {
    return this.lock(id,(_,running)=>{
      if (running) throw Error('请先停止任务');
      this.db.prepare('DELETE FROM tasks WHERE id=?').run(id);
      return {id,removed:true};
    });
  }
}

export function describe(task) {
  const labels={pending:'待执行',running:'执行中',paused:'已暂停',failed:'未完成',done:'完成',cancelled:'已取消',review:'待核对'};
  const u=task.usage;
  return [task.input.prompt,labels[task.state]+' · '+task.id,task.reason,
    ...task.steps.map(s=>s.id+'. '+labels[s.state]+' · '+s.title+(s.pendingWrite?'（上次操作结果未知，禁止自动重试）\n'+JSON.stringify(s.pendingWrite):'')),
    '主模型 '+u.requests+' 次 · 输入 '+u.input+' / 输出 '+u.output+' tokens'+(u.estimated?'（含估算）':'')+
      ' · 识图 '+u.visionPages+' 页 · '+Math.round(task.elapsedMs/1000)+' 秒'+(u.cost==null?'':' · 估算 ¥'+u.cost.toFixed(4)),
    task.state==='done'?task.steps.at(-1)?.output:null].filter(Boolean).join('\n');
}
