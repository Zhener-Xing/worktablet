import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const defaultDirectory = process.env.ZHIXU_AGENT_DIR || join(homedir(),'Library/Application Support/ZhixuLibrary/agent-v2');
export function open(directory) {
  let path = ':memory:';
  if (directory !== path) {
    mkdirSync(directory,{recursive:true,mode:0o700});
    if (!lstatSync(directory).isDirectory()) throw Error('请选择独立的本机索引目录');
    path = join(directory,'index.sqlite');
    if (lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('索引文件不能是符号链接');
  }
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path,0o600);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS memory (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT UNIQUE NOT NULL, updated INTEGER, model TEXT, vector BLOB
    );
    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY, name TEXT, kind TEXT, version TEXT, pages INTEGER, pending TEXT, updated INTEGER
    );
    CREATE TABLE IF NOT EXISTS pages (
      id TEXT REFERENCES sources ON DELETE CASCADE, page INTEGER, text TEXT, mode TEXT,
      PRIMARY KEY(id,page)
    );
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT REFERENCES sources ON DELETE CASCADE, page INTEGER, pos INTEGER, text TEXT, model TEXT, vector BLOB,
      PRIMARY KEY(id,page,pos)
    );
  `);
  return db;
}

// Some PDF fonts map Chinese glyphs to Unicode radical symbols. Fold these and
// line wraps only for search. Preserve the copied text, including TeX, in pages.
const radicals = new Map([... '⻅⻉⻋⻓⻔⻗⻘⻙⻚⻛⻜⻝⻢⻣⻤⻥⻦⻧⻨⻩⻬⻮⻰⻳']
  .map((c,i)=>[c,'见贝车长门雨青韦页风飞食马骨鬼鱼鸟卤麦黄齐齿龙龟'[i]]));
function searchable(text) {
  return text.normalize('NFKC').replace(/[⺀-⻳]/gu,c=>radicals.get(c)??c)
    .replace(/(?<=\p{Script=Han})[ \t]*\r?\n[ \t]*(?=\p{Script=Han})/gu,'').toLowerCase();
}
function embeddingText(text) {
  const lines = new Set(text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean));
  return searchable([...lines].join('\n'));
}

// Keep equations intact in the page table. The overlapping passages are for ranking only.
function passages(pages) {
  const chunks = [];
  for (const {page,text} of pages) {
    const chars = Array.from(text);
    for (let pos=0; pos<chars.length; pos+=300) {
      const value = chars.slice(pos,pos+360).join('').trim();
      if (value) chunks.push({page,pos,text:value});
      if (pos+360 >= chars.length) break;
    }
  }
  return chunks;
}

function tokens(text) {
  const counts = new Map();
  const add = (token,w=1) => counts.set(token, Math.min(3,(counts.get(token)||0)+w));
  for (const word of text.match(/[\p{Script=Han}]+|[\p{L}\p{N}_]+/gu) || []) {
    if (!/\p{Script=Han}/u.test(word)) add(word);
    else {
      const chars = [...word];
      chars.forEach((c,i)=>{add(c,0.35); if (i) add(chars[i-1]+c);});
    }
  }
  return counts;
}
function dense(v) {
  if (!v || v.byteLength%4) return null;
  if (v.byteOffset%4) v = Uint8Array.from(v);
  return new Float32Array(v.buffer,v.byteOffset,v.byteLength/4);
}

// Blend the cosine of normalized sentence vectors with coverage of sparse query terms.
// Separate model revisions and languages never share a vector space.
function rank(rows,query,embedding,limit) {
  query = searchable(query);
  const terms = tokens(query);
  const total = [...terms.values()].reduce((a,b)=>a+b,0) || 1;
  const q = dense(embedding.vector);
  const best = [];
  for (const {model,vector,...row} of rows) {
    const normalized = searchable(row.text);
    const candidate = tokens(normalized);
    let shared = 0;
    for (const [word,count] of terms) shared += Math.min(count,candidate.get(word)||0);
    const exact = normalized.includes(query);
    const lexical = Math.max(shared/total,exact ? 1 : 0);
    const v = model && embedding.model===model ? dense(vector) : null;
    let cosine = 0;
    if (q && v?.length===q.length) for (let i=0;i<q.length;i++) cosine+=q[i]*v[i];
    if (model?.startsWith('zh-') && !model.includes('words')) cosine = Math.max(0,(cosine-0.93)/0.07);
    if (lexical < 0.13 && cosine < 0.38) continue;
    const score = 0.61*Math.max(0,cosine)+0.39*lexical+(exact ? 0.22 : 0);
    const match = {...row,score:+score.toFixed(4),semantic:!!v};
    if (best.length===limit && best.at(-1).score>=match.score) continue;
    best.push(match);
    best.sort((a,b)=>b.score-a.score);
    if (best.length>limit) best.pop();
  }
  return best;
}
const info = row => row && {...row,pending:JSON.parse(row.pending)};
const requireText = (text,max=1000) => {
  if (typeof text!=='string' || !text.trim() || text.length>max || text.includes('\0')) throw Error('需要有效文本，长度上限为 '+max);
  return text.trim();
};

export class Store {
  constructor({directory=defaultDirectory,embed,signal,progress}) {
    this.db = open(directory);
    this.embed = texts => embed(texts.map(embeddingText),signal);
    this.signal = signal;
    this.progress = progress;
  }
  close() { this.db.close(); }
  memoryById(id) {
    return this.db.prepare('SELECT id,text,kind FROM memory WHERE id=?').get(requireText(id));
  }
  async memory({action,id,text,kind,query,offset=0}) {
    const db = this.db;
    if (action==='list') return {memories:db.prepare('SELECT id,kind,text,updated FROM memory ORDER BY updated DESC LIMIT 10 OFFSET ?').all(offset),
      total:db.prepare('SELECT count(*) AS n FROM memory').get().n};
    if (action==='search') {
      query = requireText(query);
      return {memories:rank(db.prepare('SELECT * FROM memory').iterate(),query,(await this.embed([query]))[0],8)};
    }
    if (action==='forget') {
      const removed = db.prepare('DELETE FROM memory WHERE id=?').run(requireText(id)).changes;
      return {id,removed};
    }
    if (action!=='save') throw Error('未知记忆操作');
    text = requireText(text);
    const previous = id===undefined ? null : this.memoryById(id);
    if (id!==undefined && !previous) throw Error('待更新的记忆不存在');
    const match = db.prepare('SELECT id,kind FROM memory WHERE text=?').get(text);
    if (match && id!==undefined && id!==match.id) throw Error('该内容已有记忆');
    kind ??= previous?.kind ?? match?.kind ?? 'fact';
    id ??= match?.id ?? randomUUID();
    const [{model,vector}] = await this.embed([text]);
    this.signal.throwIfAborted();
    if (match || previous) {
      const result = db.prepare('UPDATE memory SET kind=?,text=?,updated=?,model=?,vector=? WHERE id=? AND text=?')
        .run(kind,text,Date.now(),model??null,vector??null,id,previous?.text??text);
      if (!result.changes) throw Error('记忆已变更，请重新核对');
    } else db.prepare('INSERT INTO memory VALUES(?,?,?,?,?,?)').run(id,kind,text,Date.now(),model??null,vector??null);
    return {id,kind,saved:true};
  }
  async recall(prompt) {
    const prefs = this.db.prepare("SELECT id,kind,text FROM memory WHERE kind='preference' ORDER BY updated DESC LIMIT 5").all();
    if (!this.db.prepare("SELECT 1 FROM memory WHERE kind='fact' LIMIT 1").get()) return prefs;
    const query = prompt.slice(0,600);
    const facts = rank(this.db.prepare("SELECT * FROM memory WHERE kind='fact'").iterate(),query,(await this.embed([query]))[0],4);
    return prefs.concat(facts.filter(m=>m.score>=0.28));
  }
  source(id) { return info(this.db.prepare('SELECT * FROM sources WHERE id=?').get(id)); }
  remove(id) {
    return {id,removed:this.db.prepare('DELETE FROM sources WHERE id=?').run(requireText(id)).changes};
  }
  page(id,n) { return this.db.prepare('SELECT page,text,mode FROM pages WHERE id=? AND page=?').get(id,n); }
  read({id,page=1,offset=0}) {
    const source = this.source(requireText(id));
    if (!source) throw Error('尚未建立索引');
    const row = this.page(id,page);
    if (!row) throw Error('页码越界，页数为 '+source.pages);
    const chars = [...row.text];
    return {source,page,mode:row.mode,text:chars.slice(offset,offset+6000).join(''),
      nextOffset:offset+6000<chars.length ? offset+6000 : null};
  }
  async search({query,ids,offset=0}) {
    const args = ids ?? [];
    if (args.length>200) throw Error('请减少查询范围');
    const where = args.length ? ' WHERE s.id IN ('+args.map(()=>'?').join(',')+')' : '';
    if (query===undefined) return {sources:this.db.prepare('SELECT * FROM sources s'+where+' ORDER BY updated DESC LIMIT 30 OFFSET ?').all(...args,offset).map(info),
      total:this.db.prepare('SELECT count(*) AS n FROM sources s'+where).get(...args).n};
    query = requireText(query);
    const [embedding] = await this.embed([query]);
    const rows = this.db.prepare(`SELECT s.name,s.kind,s.version,c.* FROM chunks c JOIN sources s ON s.id=c.id`+where).iterate(...args);
    return {matches:rank(rows,query,embedding,8)};
  }
  async replace({id,name,kind,version},pages) {
    const chunks = passages(pages);
    for (let i=0;i<chunks.length;i+=256) {
      this.signal.throwIfAborted();
      this.progress?.('正在生成本机向量 '+Math.min(i+256,chunks.length)+' / '+chunks.length);
      const batch = chunks.slice(i,i+256);
      const vectors = await this.embed(batch.map(c=>c.text));
      batch.forEach((c,n)=>Object.assign(c,vectors[n]));
    }
    this.signal.throwIfAborted();
    const pending = pages.filter(p=>p.mode==='pending').map(p=>p.page);
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM sources WHERE id=?').run(id);
      db.prepare('INSERT INTO sources VALUES(?,?,?,?,?,?,?)').run(id,name,kind,version,pages.length,JSON.stringify(pending),Date.now());
      const page = db.prepare('INSERT INTO pages VALUES(?,?,?,?)');
      const chunk = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?)');
      for (const p of pages) page.run(id,p.page,p.text,p.mode);
      for (const c of chunks) chunk.run(id,c.page,c.pos,c.text,c.model??null,c.vector??null);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return {...this.source(id),chunks:chunks.length,semanticChunks:chunks.filter(c=>c.vector).length};
  }
}
