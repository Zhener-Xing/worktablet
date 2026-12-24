// Integration test on this Mac. Uses a private temporary book and checks every captured byte.
const https = require("node:https");
const {readFileSync} = require("node:fs");
const {randomBytes,createHash} = require("node:crypto");
const assert = require("node:assert/strict");
const [token,pin] = readFileSync(process.env.HOME + "/Library/Application Support/ZhixuLibrary/client.config","utf8").trim().split("\n");
const host = require("./tools/client").serverHost();
async function api(action,args={},auth=true) {
  return new Promise((resolve,reject)=>{
    const req=https.request({host,port:7000,path:"/api/library",method:"POST",agent:false,rejectUnauthorized:false,
      headers:{"Content-Type":"application/json"}},res=>{
      let s="";
      res.on("data",chunk=>s+=chunk);
      res.on("end",()=>{try{const result=JSON.parse(s); if(result.error) reject(Error(result.error)); else resolve(result);}catch(e){reject(e);}});
    });
    req.setTimeout(35000,()=>req.destroy(Error("timeout")));
    req.on("error",reject);
    req.on("socket",socket=>socket.on("secureConnect",()=>{
      if (createHash("sha256").update(socket.getPeerCertificate().raw).digest("hex") !== pin) return req.destroy(Error("pin"));
      if(auth) req.setHeader("Authorization","Bearer "+token);
      req.end(JSON.stringify({action,...args}));
    }));
  });
}
async function test(){
  await assert.rejects(api("list",{},false),/未授权/);
  const {chunkSize}=await api("list");
  const root=await api("create",{parent:null,kind:"folder",name:"Library test "+Date.now()});
  let count=1;
  try {
    const n=await api("create",{parent:root.id,kind:"note",name:"一"}); count++;
    const nested=await api("create",{parent:n.id,kind:"note",name:"二"}); count++;
    const saved=await api("save",{id:nested.id,revision:1,body:"测试🌿"});
    assert.equal(saved.body,"测试🌿");
    await assert.rejects(api("save",{id:nested.id,revision:1,body:"old"}),/修改/);
    await assert.rejects(api("move",{id:root.id,revision:1,parent:nested.id}),/下级/);
    await api("shelf",{ids:[root.id],value:false});
    const bytes=randomBytes(chunkSize+40);
    const file=await api("create",{parent:n.id,kind:"upload",name:"测试.pptx",size:bytes.length}); count++;
    const id=file.id;
    await api("part",{id,index:0,data:bytes.subarray(0,chunkSize).toString("base64")});
    await assert.rejects(api("finish",{id}),/完整/);
    await api("part",{id,index:1,data:bytes.subarray(chunkSize).toString("base64")});
    await api("finish",{id});
    const parts=await Promise.all([0,1].map(index=>api("read",{id,index})));
    assert.ok(Buffer.concat(parts.map(p=>Buffer.from(p.data,"base64"))).equals(bytes));
    const {items}=await api("list");
    assert.equal(items.find(r=>r.id===root.id).shelf,0);
    assert.equal(items.find(r=>r.id===id).parent,n.id);
    console.log("auth, tree, revision, cycle, shelf and file roundtrip passed");
  } finally {await api("delete",{id:root.id,count});}
}
test().catch(e=>{console.error(e.message);process.exitCode=1});
