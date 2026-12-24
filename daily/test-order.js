// Run from the staged service directory via a local MySQL administrator.
// A private, connection-scoped temporary table shadows the production table.
"use strict";
const mysql = require("mysql2/promise");
const assert = require("node:assert/strict");
const {request,pool} = require("./db");
async function test(){
  const conn=await mysql.createConnection({
    user:"root",database:"daily01",socketPath:"/var/run/mysqld/mysqld.sock",charset:"utf8mb4"
  });
  try{
    const ddl=require("node:fs").readFileSync(__dirname+"/schema.sql","utf8").replace("CREATE TABLE IF NOT EXISTS","CREATE TEMPORARY TABLE");
    assert.match(ddl,/CREATE TEMPORARY TABLE library_items/);
    await conn.query(ddl);
    const [def]=await conn.query("SHOW CREATE TABLE library_items");
    assert.match(def[0]["Create Table"],/CREATE TEMPORARY TABLE/);
    if(!def[0]["Create Table"].includes("sort_order"))
      await conn.query("ALTER TABLE library_items ADD COLUMN sort_order INT UNSIGNED NOT NULL DEFAULT 2147483647");
    conn.release=()=>{};
    pool.getConnection=async()=>conn;
    pool.query=conn.query.bind(conn);
    pool.execute=conn.execute.bind(conn);
    const create=(name,parent=null,kind="note")=>request({action:"create",name,parent,kind});
    const move=(n,parent,anchor=null,placement="end")=>request({action:"move",id:n.id,revision:n.revision,parent,anchor,placement});
    const children=async parent=>(await request({action:"list"})).items.filter(n=>n.parent===parent).map(n=>n.name);
    assert.deepEqual(await children(null),[]);
    const a=await create("A"),b=await create("B",null,"folder");
    const folder=await create("folder",a.id,"folder");
    const bottom=await create("nested",folder.id);
    const file=await request({action:"create",kind:"upload",name:"doc.pdf",parent:b.id,size:3});
    await request({action:"part",id:file.id,index:0,data:"YWJj"});
    await request({action:"finish",id:file.id});
    const moved=await move(folder,b.id,file.id,"before");
    assert.deepEqual(await children(b.id),["folder","doc.pdf"]);
    assert.deepEqual(await children(folder.id),["nested"]);
    await assert.rejects(move(b,bottom.id),/下级/);
    await assert.rejects(move(moved,b.id,bottom.id,"after"),/目标/);
    const f=await move(moved,b.id,file.id,"after");
    assert.deepEqual(await children(b.id),["doc.pdf","folder"]);
    await move(file,a.id);
    const [[part]]=await conn.execute("SELECT payload FROM library_items WHERE parent_id=? AND part_no=0",[file.id]);
    assert.equal(part.payload.toString(),"abc");
    await request({action:"shelf",ids:[b.id],value:false});
    const book=await move(b,null,a.id,"before");
    assert.equal(book.shelf,0);
    assert.deepEqual(await children(null),["B","A"]);
    await move(f,null,b.id,"after");
    assert.deepEqual(await children(null),["B","folder","A"]);
    const c=await request({action:"createCabinet",name:"课程"});
    await assert.rejects(request({action:"createCabinet",name:"课程"}),/同名/);
    const fileBooks=(ids,cabinet)=>request({action:"fileBooks",ids,cabinet});
    const byId=async id=>(await request({action:"list"})).items.find(n=>n.id===id);
    await assert.rejects(fileBooks([a.id,bottom.id],c.id),/整本/);
    assert.equal((await byId(a.id)).cabinet,null);
    await fileBooks([a.id,b.id],c.id);
    assert.equal((await byId(a.id)).cabinet,c.id);
    assert.equal((await byId(b.id)).shelf,0);
    assert.equal((await byId(file.id)).parent,a.id);
    assert.equal((await byId(a.id)).revision,a.revision);
    assert.deepEqual(await children(null),["B","folder","A"]);
    await assert.rejects(request({action:"delete",id:c.id,count:1}));
    await assert.rejects(move(book,c.id));
    const renamed=await request({action:"renameCabinet",id:c.id,revision:c.revision,name:"课程资料"});
    assert.equal((await request({action:"list"})).cabinets[0].name,"课程资料");
    await fileBooks([a.id],null);
    await move(book,a.id);
    assert.equal((await byId(b.id)).cabinet,null);
    const extra=await request({action:"create",kind:"note",parent:null,name:"C",cabinet:c.id});
    assert.equal(extra.cabinet,c.id);
    await assert.rejects(request({action:"deleteCabinet",id:c.id,revision:c.revision}),/更改/);
    await request({action:"deleteCabinet",id:c.id,revision:renamed.revision});
    assert.equal((await byId(extra.id)).cabinet,null);
    assert.equal((await request({action:"list"})).cabinets.length,0);
    await assert.rejects(fileBooks([a.id],c.id),/不存在/);
    console.log("PASS: cabinets, rename, batch atomicity, reparenting, unfile and delete without losing books");
    console.log("PASS: reorder, cross-book move, subtree, binary, cycle, stale anchor and shelf membership");
  } finally {await conn.end();await pool.end()}
}
test().catch(e=>{console.error(e.message);process.exitCode=1});
