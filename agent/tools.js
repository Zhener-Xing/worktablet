import libraryTools from '../daily/tools/index.js';
import { knowledgeTools } from './knowledge.js';
import { validate } from '../daily/tools/tool.js';
import { actions, undoRecord } from './actions.js';
const registry = {...libraryTools,...knowledgeTools,...actions};
export const readonly = new Set(['library','get_documents','read_index','search_index','memory','read_selection','get_workspace']);

export const definitions = Object.values(registry).map(({name,description,inputSchema}) => ({
  type:'function',
  function:{
    name, parameters:inputSchema,
    description:name === 'get_documents'
      ? '按 ids 读取文档。Note 返回正文，原件默认仅返回元数据。只有 download:true 才下载。' : description
  }
}));

function prepare(call) {
  const name = call.function.name;
  if (!Object.hasOwn(registry,name)) throw Error('未注册的工具');
  let args;
  try { args = JSON.parse(call.function.arguments); }
  catch { throw Error('参数必须是合法 JSON'); }
  validate(registry[name].inputSchema,args);
  const permissions = [];
  switch (name) {
    case 'get_workspace':
    case 'read_selection':
      break;
    case 'open_document':
    case 'navigate_page':
      permissions.push('navigate');
      break;
    case 'export_document':
      permissions.push('download');
      break;
    case 'update_document':
    case 'append_document':
    case 'create_chapter':
    case 'undo_action':
      permissions.push('write');
      break;
    case 'memory':
      if (['save','forget'].includes(args.action)) permissions.push('memory');
      break;
    case 'index_documents':
      permissions.push('index');
      if (args.all) permissions.push('all');
      break;
    case 'forget_index':
      permissions.push('index');
      break;
    case 'search_index':
    case 'read_index':
      break;
    case 'library':
      if (args.action !== 'search') permissions.push('write');
      break;
    case 'get_documents':
    case 'download_files':
      if (name === 'get_documents') args.download ??= false;
      if (args.all) permissions.push('all');
      if (name === 'download_files' || args.download) permissions.push('download');
      break;
    case 'move_document':
    case 'shelve_books':
    case 'create_book':
      permissions.push('write');
      break;
    default: throw Error('工具没有权限配置');
  }
  return {name,args,permissions};
}

export function executor(host) {
  const {api, approve, signal, trace, knowledge, policy} = host;
  const completed = new Map();
  const creations = new Map();
  let writesBlocked = false;
  return async call => {
    let action;
    try { action = prepare(call); }
    catch (error) { trace.push({name:"invalid",status:"error"}); return {error:error.message}; }
    const {name,args,permissions} = action;
    const effect = permissions.some(p=>p!=='all');
    if (policy && ((effect && policy.action!==name) || (!effect && !readonly.has(name)))) {
      trace.push({name,status:'blocked'});
      return {error:'当前步骤不允许这项操作'};
    }
    const write = permissions.some(p=>['write','memory','index'].includes(p));
    if (writesBlocked && write) return {error:'本轮已停止写入，请先核对先前操作'};
    // All tool arguments are scalars or arrays of IDs. Stabilize key order.
    const key = name + JSON.stringify(args,Object.keys(args).sort());
    if (creations.has(key)) return creations.get(key);
    if (permissions.length && completed.has(key)) return completed.get(key);
    signal.throwIfAborted();
    const preview = structuredClone(action);
    if (write && name==='memory' && args.id?.trim()) preview.args.previous = knowledge.store.memoryById(args.id)?.text;
    if (name==='forget_index') preview.args.source = knowledge.store.source(args.id)?.name;
    if (name==='undo_action') {
      const record=undoRecord(host,args.undoId);
      if (!record) { trace.push({name,status:'error'}); return {error:'没有可撤销的正文修改'}; }
      args.undoId = record.token;
      Object.assign(preview.args,{undoId:record.token,id:record.id,name:record.name,revision:record.revision,restore:record.prior});
    }
    if (policy && effect && policy.committed()) return {error:'当前步骤已执行一次，请直接报告结果'};
    if (permissions.length && await approve(preview, signal) !== true) {
      if (write) writesBlocked = true;
      trace.push({name,status:'denied'});
      policy?.denied(name);
      const denied = {error:'操作未获授权，请停止此操作',denied:true};
      completed.set(key,denied);
      return denied;
    }
    signal.throwIfAborted();
    if (effect) policy?.begin(action);
    const entry = {name,status:'started'};
    const start=Date.now();
    trace.push(entry);
    let submitted=false;
    const trackedApi=(method,params)=>{
      if (!['list','read'].includes(method)) submitted=true;
      return api(method,params);
    };
    try {
      if (permissions.includes('write') && host.workspace) {
        const flushed=await host.workspace('flush',{},signal);
        if (!flushed?.ok) throw Error('工作台有未保存的改动，请先保存');
      }
      const target=Object.hasOwn(knowledgeTools,name) ? knowledge : Object.hasOwn(actions,name) ? {...host,api:trackedApi} : trackedApi;
      const result = await registry[name].execute(args,target);
      if (permissions.includes('write') && host.workspace) {
        try {
          if (!(await host.workspace('refresh',{},signal))?.ok) result.warning='已提交，工作台需手动刷新';
        } catch { result.warning='已提交，工作台需手动刷新'; }
      }
      entry.status = result.errors?.length || result.indexed?.some(item=>item.pending?.length) ? 'partial' : 'ok';
      if (write) {
        if (result.undoId) entry.undoId=result.undoId;
        entry.ids = result.ids ?? result.indexed?.map(item=>item.id) ?? [result.id];
        // A later write can reverse an earlier move, classification or shelf change.
        for (const [previous,value] of completed) if (!value.denied) completed.delete(previous);
        if (name === 'create_book' || (name === 'library' && args.action === 'createCabinet'))
          creations.set(key,result);
      }
      if (effect && policy) await policy.commit(action,result,entry,api);
      if (permissions.length) completed.set(key,result);
      return result;
    } catch (error) {
      entry.status = 'error';
      if (effect) policy?.failed(name,error.partial,permissions.includes('write')&&!submitted);
      if (write) writesBlocked = true;
      if (error.partial?.createdId) entry.createdId = error.partial.createdId;
      signal.throwIfAborted();
      // Never send stack traces, local credential paths or transport details.
      const message = error.code || error.message.includes('client.config') ? '图书馆连接或本地文件操作失败' : error.message;
      return {error:message,...error.partial,...(write ? {verifyBeforeRetry:true} : {})};
    } finally { entry.ms=Date.now()-start; }
  };
}
