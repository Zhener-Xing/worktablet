import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { catalog } from '../daily/tools/catalog.js';
import { download } from '../daily/tools/read.js';
import { tool,ids } from '../daily/tools/tool.js';
import { Store } from './store.js';
import * as native from './native.js';

const string = {type:'string'};
const offset = {type:'number',minimum:0,description:'从 0 开始的偏移量'};
const id = {type:'string',description:'取自工具结果的完整 ID'};
const query = {type:'string',description:'简短的检索词或自然语言问题'};
const yes = {type:'boolean'};
export const knowledgeTools = {
  memory:tool('memory','管理用户明确要求的长期记忆。save 提供 text，可用已有 id 更新。forget 必须指定 id。list 可分页，search 提供 query。',
    {action:{type:'string',enum:['save','list','search','forget']},id,text:string,query,offset,
      kind:{type:'string',enum:['fact','preference'],description:'个人事实或长期回答偏好'}},['action'],(args,k)=>k.store.memory(args)),
  index_documents:tool('index_documents','将图书馆的 Note 或整本 PDF 解析到本机索引。传 ids，文件夹加 recursive。all 表示全馆。会临时下载 PDF。扫描页按客户端授权设置进行云端识别。',
    {ids,all:yes,recursive:yes,refresh:{type:'boolean',description:'明确要求重建时使用'},
      visionAll:{type:'boolean',description:'仅当用户要求逐页用云端识图（例如公式书）时设为 true'}},[],(args,k)=>k.index(args)),
  search_index:tool('search_index','在已解析的 PDF 和 Note 中按 query 做混合向量检索。可指定 ids。不传 query 列出已索引资料。',
    {query,ids,offset},[],(args,k)=>k.store.search(args)),
  read_index:tool('read_index','按索引 ID 和从 1 开始的 PDF 页码读取原文。长页用 nextOffset 继续。Note 只有第 1 页。',
    {id,page:{type:'number',minimum:1},offset},['id'],(args,k)=>k.store.read(args)),
  forget_index:tool('forget_index','按 ID 移除一份本机索引，保留图书馆和本机原件。',{id},['id'],(args,k)=>k.store.remove(args.id))
};

const digest = value => createHash('sha256').update(value).digest('hex');
export class Knowledge {
  constructor({api,signal,approve,vision,progress,directory,engine=native,extendForIndexing}) {
    Object.assign(this,{api,signal,approve,vision,progress,directory,engine,extendForIndexing});
  }
  get store() {
    return this.db ??= new Store({directory:this.directory,signal:this.signal,embed:this.engine.embed,progress:this.progress});
  }
  close() { this.db?.close(); }
  async local(path,{visionAll=false,refresh=false}={}) {
    this.extendForIndexing?.();
    const file = await realpath(path);
    if (!/\.pdf$/i.test(file) || !(await stat(file)).isFile()) throw Error('请选择 PDF 文件');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file,{signal:this.signal})) hash.update(chunk);
    const meta = {id:'local-'+digest(file).slice(0,24),name:basename(file),kind:'pdf',version:hash.digest('hex')};
    return this.pdf(meta,()=>file,{visionAll,refresh});
  }
  async index(options) {
    this.extendForIndexing?.();
    const {ids,all,recursive,refresh} = options;
    if (!!ids===!!all) throw Error('请指定 ids 或 all:true，二选一');
    const tree = await catalog(this.api);
    const items = tree.select({ids,all,recursive});
    const indexed=[],errors=[],skipped=[];
    for (const item of items) {
      this.signal.throwIfAborted();
      const {id,kind} = item;
      const name = tree.describe(item).path.join(' / ');
      const version = JSON.stringify([item.revision,item.updated,item.size,kind==='note' ? digest(item.body??'') : null]);
      const meta = {id,kind,name,version};
      let directory;
      try {
        if (kind==='note') {
          const previous = this.store.source(id);
          if (!refresh && previous?.version===version && previous.name===name) indexed.push({...previous,cached:true});
          else indexed.push(await this.store.replace(meta,[{page:1,text:item.body??'',mode:'text'}]));
        } else if (kind==='file' && /\.pdf$/i.test(item.name)) {
          indexed.push(await this.pdf({...meta,kind:'pdf'},async()=>{
            directory = await mkdtemp(join(tmpdir(),'zhixu-index-'));
            return download(this.api,item,tree.chunkSize,directory);
          },options));
        } else skipped.push(id);
      } catch (e) {
        this.signal.throwIfAborted();
        errors.push({id,error:e.code ? '读取或保存失败' : e.message});
      } finally {
        if (directory) await rm(directory,{recursive:true,force:true});
      }
    }
    return {indexed,skipped,errors};
  }
  async pdf(meta,getFile,{visionAll,refresh}) {
    const {id,name,version} = meta;
    const old = this.store.source(id);
    const same = old?.version===version && !refresh;
    if (same && old.name===name && !old.pending.length && !visionAll) return {...old,cached:true};
    this.progress?.('解析整本 PDF · '+name);
    const file = await getFile();
    const pages = await this.engine.extract(file,this.signal);
    if (!pages.length) throw Error('PDF 没有页面');
    const scans = [];
    for (const p of pages) {
      const previous = same && this.store.page(id,p.page);
      if (previous?.mode==='vision') Object.assign(p,previous);
      else if (p.scan || (visionAll && p.text)) { p.mode='pending'; scans.push(p); }
      else p.mode=p.text ? 'text' : 'blank';
    }
    const warnings=[];
    if (scans.length) {
      const action = {name:'scan_pdf',permissions:['vision'],args:{
        name,id,count:scans.length,pages:scans.map(p=>p.page),provider:'云端 · 逐页发送图片，可能产生费用'
      }};
      this.signal.throwIfAborted();
      if (await this.approve(action,this.signal)===true) {
        let failed = 0;
        const started = Date.now();
        for (const p of scans) {
          this.signal.throwIfAborted();
          if (Date.now()-started>45*60*1000) {
            warnings.push('已保留完成的页面，请再次导入以继续识别');
            break;
          }
          this.progress?.('云端识别第 '+p.page+' / '+pages.length+' 页');
          try {
            const image = await this.engine.render(file,p.page,this.signal);
            const text = await this.vision(image,this.signal);
            if (!text?.trim()) throw Error('没有有效文字');
            p.text = text;
            p.mode = 'vision';
            failed = 0;
          } catch (e) {
            this.signal.throwIfAborted();
            warnings.push('第 '+p.page+' 页识别失败'+(e.message.startsWith('云端') ? '，'+e.message : ''));
            if (++failed>=3) { warnings.push('连续失败，已暂停后续识别'); break; }
          }
        }
      } else warnings.push('未授权云端识图，保留可提取的文字层');
    }
    const result = await this.store.replace(meta,pages);
    return {...result,warnings};
  }
}
