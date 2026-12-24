"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {PassThrough} = require("node:stream");
const {modelGateway} = require("./ai");

function client() {
  const out = new PassThrough();
  out.statusCode = 200;
  out.status = code=>{out.statusCode=code; return out;};
  out.json = data=>out.end(JSON.stringify(data));
  out.setHeader = ()=>{};
  out.flushHeaders = ()=>{out.headersSent=true;};
  out.text = "";
  out.on("data",chunk=>{out.text+=chunk.toString();});
  return out;
}
const chat = {params:{provider:"deepseek"},body:{stream:true,messages:[{role:"user",content:"test"}]}};
const vision = {params:{provider:"doubao"},body:{image:"data:image/png;base64,iVBORw0KGgo=",prompt:"read"}};

test("gateway reads keys per request, uses fixed providers and never forwards headers or arbitrary image URLs",async()=>{
  const requests=[];
  let count=0;
  const gateway=modelGateway({
    load:async()=>({DEEPSEEK_API_KEY:"fixture-"+(++count),ARK_API_KEY:"vision"}),
    request:async(url,opts)=>{
      requests.push({url,...opts,body:JSON.parse(opts.body)});
      return Response.json({ok:true});
    }
  });
  for (const input of [vision,chat]) {
    const res=client();
    await gateway({...input,body:{...input.body,stream:false,url:"http://invalid",model:"untrusted",store:true}},res);
    assert.equal(res.statusCode,200);
    assert.equal(res.text,'{"ok":true}');
  }
  assert.equal(requests[0].headers.Authorization,"Bearer vision");
  assert.equal(requests[0].body.store,false);
  assert.equal(requests[1].headers.Authorization,"Bearer fixture-2");
  assert.equal(requests[1].body.model,"deepseek-flash");
  assert.deepEqual(requests.map(r=>new URL(r.url).hostname),["ark.cn-beijing.volces.com","api.deepseek.com"]);
  assert.ok(requests.every(r=>r.redirect==="error" && !r.body.url));
  const res=client();
  await gateway({...vision,body:{prompt:"read",image:"https://invalid/"}},res);
  assert.equal(res.statusCode,400);
  assert.equal(count,2);
});

test("SSE reaches the client before completion, disconnect aborts upstream",async()=>{
  let control,signal;
  const gateway=modelGateway({load:async()=>({DEEPSEEK_API_KEY:"fixture"}),
    request:async(url,opts)=>{
      signal=opts.signal;
      return new Response(new ReadableStream({start(c){control=c;}}),{headers:{"Content-Type":"text/event-stream"}});
    }});
  const res=client();
  const received=new Promise(resolve=>res.once("data",resolve));
  const pending=gateway(chat,res);
  await new Promise(resolve=>setImmediate(resolve));
  control.enqueue(Buffer.from("data: first\n\n"));
  await received;
  assert.equal(res.text,"data: first\n\n");
  assert.ok(!signal.aborted);
  res.destroy();
  await pending;
  assert.ok(signal.aborted);
});

test("upstream failures are sanitized",async()=>{
  const res=client();
  await modelGateway({load:async()=>({DEEPSEEK_API_KEY:"fixture"}),
    request:async()=>new Response("private upstream response",{status:401})})(chat,res);
  assert.equal(res.statusCode,502);
  assert.doesNotMatch(res.text,/private|fixture/);
});
