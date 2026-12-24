import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { catalog } from '../daily/tools/catalog.js';
import { tool, name, check } from '../daily/tools/tool.js';
import { makePDF } from './native.js';

const id = {type:'string',description:'图书馆条目 ID'};
const revision = {type:'number',minimum:0,description:'上次读取到的 revision，不能猜测'};
const body = {type:'string',description:'Note 的纯文本，公式保留 LaTeX 源码'};
const page = {type:'number',minimum:1};
const command = (key,description,fields,required,run)=>tool(key,description,fields,required,run);
function validText(text) {
  check(!text.includes('\0') && Buffer.byteLength(text)<=4*1024**2 && Buffer.byteLength(JSON.stringify(text))<10*1024**2-256,'笔记包含空字符或超出大小限制');
}
function undoDB(host) {
  const db=host.knowledge.store.db;
  db.exec('CREATE TABLE IF NOT EXISTS edit_undo (token TEXT PRIMARY KEY,id TEXT,name TEXT,revision INTEGER,prior TEXT,created INTEGER,priorRevision INTEGER)');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('edit_undo') WHERE name='priorRevision'").get())
    db.exec('ALTER TABLE edit_undo ADD COLUMN priorRevision INTEGER');
  return db;
}
export function undoRecord(host,token) {
  const db=undoDB(host);
  return token===undefined ? db.prepare('SELECT * FROM edit_undo ORDER BY rowid DESC LIMIT 1').get() :
    db.prepare('SELECT * FROM edit_undo WHERE token=?').get(token);
}
async function verifyNote(host,id,expected,revision) {
  const row=(await catalog(host.api)).get(id);
  check(row.kind==='note' && row.revision===revision && (row.body??'')===expected,'写入后的版本或正文不一致，请核对');
  return row;
}
async function edit(host,args,append) {
  const n=(await catalog(host.api)).get(args.id);
  check(n.kind==='note' && n.revision===args.revision,'仅支持未发生版本变化的 Note，请重新读取');
  const before=n.body??'';
  const text=append ? before+args.body : args.body;
  validText(text);
  if (text===before) return {id:n.id,revision:n.revision,unchanged:true};
  const db=undoDB(host);
  const saved=await host.api('save',{id:n.id,revision:n.revision,body:text});
  const token=randomUUID();
  check(saved.revision===n.revision+1,'服务端未确认新版本');
  db.prepare('INSERT INTO edit_undo VALUES(?,?,?,?,?,?,?)').run(token,n.id,n.name,saved.revision,before,Date.now(),n.revision);
  db.prepare('DELETE FROM edit_undo WHERE rowid NOT IN (SELECT rowid FROM edit_undo ORDER BY rowid DESC LIMIT 50)').run();
  await verifyNote(host,n.id,text,saved.revision);
  return {id:n.id,name:n.name,revision:saved.revision,undoId:token,verified:true};
}
async function undo({undoId},host) {
  const record=undoRecord(host,undoId);
  check(record,'没有这条可撤销的正文修改');
  const {id,prior,revision,token}=record;
  const current=(await catalog(host.api)).get(id);
  check(current.kind==='note' && current.revision===revision,'撤销目标已有新版本，未覆盖后续修改');
  const saved=await host.api('save',{id,revision,body:prior});
  await verifyNote(host,id,prior,saved.revision);
  const db=undoDB(host);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM edit_undo WHERE token=?').run(token);
    // The original predecessor stays fixed even after repeated undo operations.
    db.prepare('UPDATE edit_undo SET revision=? WHERE id=? AND revision=?').run(saved.revision,id,record.priorRevision);
    db.exec('COMMIT');
  } catch(error) { db.exec('ROLLBACK');throw error; }
  return {id,revision:saved.revision,undone:token,verified:true};
}
async function chapter({parent,name,body=''},host) {
  validText(body);
  const tree=await catalog(host.api);
  check(['note','folder'].includes(tree.get(parent).kind),'请指定书本或章节目录的 ID');
  check(!tree.select({ids:[parent],recursive:true}).some(n=>n.parent===parent && n.name===name.trim()),'已有同名章节，请先核对');
  const created=await host.api('create',{parent,kind:'note',name:name.trim()});
  try {
    const saved=body ? await host.api('save',{id:created.id,revision:created.revision,body}) : created;
    const row=await verifyNote(host,created.id,body,saved.revision);
    check(row.parent===parent && row.name===name.trim(),'章节位置或名称不一致');
    return {id:row.id,parent,name:row.name,revision:row.revision,verified:true};
  } catch {
    throw Object.assign(Error('章节已创建，请先核对正文，勿重复创建'),{partial:{createdId:created.id}});
  }
}
async function exportDocument({id,format,recursive=false,source='library'},host) {
  let title,parts;
  if (source==='index') {
    const store=host.knowledge.store;
    const doc=store.source(id);
    check(doc,'找不到本机索引');
    check(!doc.pending.length,'还有未识别页，请完成解析后再导出');
    title=doc.name;
    parts=Array.from({length:doc.pages},(_,n)=>({title:doc.kind==='pdf'?'第 '+(n+1)+' 页':'',text:store.page(id,n+1).text}));
  } else {
    const tree=await catalog(host.api);
    title=tree.get(id).name;
    const nodes=tree.select({ids:[id],recursive});
    check(!nodes.some(n=>n.kind==='file'),'含未解析原件，请改用 source=index 导出其分页文字，或单独选择 Note');
    parts=nodes.filter(n=>n.kind==='note').map(n=>({title:n.id===id?'':n.name,text:n.body??''}));
    check(parts.length,'没有可导出的 Note');
  }
  const text=parts.map(p=>(p.title?'## '+p.title+'\n\n':'')+p.text).join('\n\n');
  check(Buffer.byteLength(text)<32*1024**2,'导出内容超过 32 MiB，请分章导出');
  const folder=host.exportDir || process.env.ZHIXU_DOWNLOAD_DIR || join(homedir(),'Downloads','知序');
  await mkdir(folder,{recursive:true,mode:0o700});
  check((await lstat(folder)).isDirectory(),'导出目录无效');
  const base=Array.from(title.replace(/[\/\\:\x00-\x1f]/g,'_').replace(/^\.+/,'')).slice(0,45).join('') || '文档';
  const path=join(folder,base+'-'+randomUUID().slice(0,8)+(format==='pdf'?'.pdf':'.md'));
  const bytes=format==='pdf' ? await makePDF(title,text,host.signal) : Buffer.from('# '+title+'\n\n'+text+'\n');
  host.signal.throwIfAborted();
  const file=await open(path,'wx',0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
    check((await file.stat()).size===bytes.length,'导出未完成');
  } catch(error) { await unlink(path).catch(()=>{}); throw error; }
  finally { await file.close(); }
  return {id,format,path,bytes:bytes.length,sections:parts.length,verified:true};
}
const workspace = method => async (args,host)=>{
  check(host.workspace,'该工具需要从桌面工作台调用');
  const result=await host.workspace(method,args,host.signal);
  check(result && !result.error,result?.error||'工作台未完成操作');
  return result;
};
export const actions={
  update_document:command('update_document','按版本替换整个 Note 正文，返回 undoId。',{id,revision,body},['id','revision','body'],(a,h)=>edit(h,a,false)),
  append_document:command('append_document','按版本原样追加正文，按需在 body 前带换行。',{id,revision,body},['id','revision','body'],(a,h)=>edit(h,a,true)),
  create_chapter:command('create_chapter','在指定书本或章节下新建 Note 子章节。',{parent:id,name,body},['parent','name'],chapter),
  undo_action:command('undo_action','撤销指定的正文替换或追加。未传 undoId 时撤销最近一次正文编辑。',{undoId:{type:'string'}},[],undo),
  read_selection:command('read_selection','获取当前问答中附带的选区文字与来源。',{},[],(_,h)=>({selections:h.selections})),
  get_workspace:command('get_workspace','查看当前工作台的标签、标题、活动文稿和 PDF 页码。',{},[],workspace('get_workspace')),
  open_document:command('open_document','在桌面打开图书馆 Note、文件或工作台条目。',{id,source:{type:'string',enum:['library','workspace']}},['id'],workspace('open_document')),
  navigate_page:command('navigate_page','跳至当前打开的 PDF 的指定页。id 可用于校验当前文稿。',{id,page},['page'],workspace('navigate_page')),
  export_document:command('export_document','导出 Note 或本机索引的文字为 Markdown 或 PDF，recursive 可包含下级 Note。',{id,format:{type:'string',enum:['markdown','pdf']},recursive:{type:'boolean'},source:{type:'string',enum:['library','index']}},['id','format'],exportDocument)
};
