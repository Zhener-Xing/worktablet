"use strict";
const fs = require("node:fs/promises");
const {Readable} = require("node:stream");
const {pipeline} = require("node:stream/promises");

// Read only the server's private file, including after an atomic key rotation.
// Do not put provider credentials into process.env or the PM2 environment.
async function credentials() {
  const config = await fs.readFile("/etc/worktablet/.env","utf8");
  return require("dotenv").parse(config);
}

function payloadFor(provider, body) {
  if (!body || typeof body !== "object") return;
  const defaults = {thinking:{type:"disabled"},max_tokens:8192};
  if (provider === "deepseek") {
    const {messages,tools,stream} = body;
    if (!Array.isArray(messages) || !messages.length || typeof stream !== "boolean" ||
        (tools !== undefined && (!Array.isArray(tools) || tools.some(t=>t?.type !== "function")))) return;
    return {...defaults,messages,tools,stream};
  }
  if (provider === "doubao") {
    const {image,prompt} = body;
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 4096 ||
        typeof image !== "string" || image.length > Math.ceil(10*1024*1024/3)*4+24 ||
        !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) return;
    return {store:false,stream:false,thinking:defaults.thinking,max_output_tokens:8192,
      input:[{role:"user",content:[{type:"input_image",image_url:image},{type:"input_text",text:prompt}]}]};
  }
}

function modelGateway({load=credentials,request=fetch}={}) {
  let active = 0;
  return async function handle(req,res) {
    const provider = req.params.provider;
    const payload = payloadFor(provider,req.body);
    if (!payload) return res.status(400).json({error:"模型请求格式无效"});
    if (active >= 12) return res.status(429).json({error:"请求繁忙"});
    active++;
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(),payload.stream ? 180000 : 60000);
    const stop = ()=>controller.abort();
    res.once("close",stop);
    try {
      const config = await load();
      const chat = provider === "deepseek";
      const key = chat ? config.DEEPSEEK_API_KEY : config.ARK_API_KEY;
      if (!key || !/^[!-~]+$/.test(key)) throw Error("configuration");
      payload.model = chat ? config.DEEPSEEK_MODEL || "deepseek-flash" :
        config.DOUBAO_MODEL || "doubao-seed-2-0-pro-260215";
      const url = chat ? "https://api.deepseek.com/chat/completions" : "https://ark.cn-beijing.volces.com/api/v3/responses";
      const upstream = await request(url,{
        method:"POST",redirect:"error",signal:controller.signal,
        headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
        body:JSON.stringify(payload)
      });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        // Do not forward provider errors, request details or headers.
        const status = [400,402,403,404,429,503,504].includes(upstream.status) ? upstream.status : 502;
        return res.status(status).json({error:"上游模型请求失败"});
      }
      const mime = payload.stream ? "text/event-stream" : "application/json";
      if (!upstream.body || !upstream.headers.get("content-type")?.toLowerCase().startsWith(mime))
        throw Error("response");
      res.setHeader("Content-Type",mime+"; charset=utf-8");
      res.setHeader("X-Accel-Buffering","no");
      res.flushHeaders();
      await pipeline(Readable.fromWeb(upstream.body),res);
    } catch {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else res.status(controller.signal.aborted ? 504 : 502).json({error:"模型服务暂不可用"});
    } finally {
      clearTimeout(timer);
      res.off("close",stop);
      controller.abort();
      active--;
    }
  };
}

module.exports = {modelGateway};
