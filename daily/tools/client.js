"use strict";
const https = require("node:https");
const tls = require("node:tls");
const {Readable} = require("node:stream");
const {createHash} = require("node:crypto");
const {readFileSync} = require("node:fs");
const {homedir} = require("node:os");
const {join} = require("node:path");

const directory = join(homedir(), "Library/Application Support/ZhixuLibrary");
const config = join(directory, "client.config");
function serverHost() {
  const host = readFileSync(join(directory,"server.host"),"utf8").trim();
  if (!/^[a-z0-9.-]+$/i.test(host)) throw Error("请检查图书馆 server.host");
  return host;
}

// The desktop app trusts one pinned leaf. Hand a socket to HTTP only after
// verifying it, including on reconnect, so no bearer header can go out early.
function connect(host, pin, done) {
  const socket = tls.connect({host, port:7000, rejectUnauthorized:false});
  const fail = error => {
    socket.destroy();
    done(error);
  };
  socket.once("error", fail);
  const timeout = () => socket.destroy(Error("图书馆连接超时"));
  socket.setTimeout(30000, timeout);
  socket.once("secureConnect", () => {
    socket.removeListener("timeout", timeout);
    socket.removeListener("error", fail);
    const cert = socket.getPeerCertificate();
    if (!cert.raw || createHash("sha256").update(cert.raw).digest("hex") !== pin)
      return fail(Error("图书馆证书指纹不匹配"));
    if (!(Date.parse(cert.valid_from) <= Date.now() && Date.now() <= Date.parse(cert.valid_to)))
      return fail(Error("图书馆证书不在有效期内"));
    if (tls.checkServerIdentity(host, cert)) return fail(Error("图书馆证书地址不匹配"));
    done(null, socket);
  });
}

function openClient(credentials = readFileSync(config, "utf8"), signal, host = serverHost()) {
  const [token, pin] = credentials.trim().split(/\r?\n/);
  if (!/^[!-~]{64}$/.test(token) || !/^[a-f0-9]{64}$/i.test(pin))
    throw Error("请检查知序图书馆 client.config 中的令牌和证书指纹");
  const agent = new https.Agent({keepAlive:true, maxSockets:1});
  agent.createConnection = (_, done) => connect(host, pin.toLowerCase(), done);
  function api(action, args = {}) {
    signal?.throwIfAborted();
    const body = JSON.stringify({action, ...args});
    if (Buffer.byteLength(body) > 10 * 1024 ** 2) throw Error("请求超过服务端 10 MiB 限制");
    return new Promise((resolve, reject) => {
      const req = https.request({
        host, port:7000, path:"/api/library", method:"POST", agent, signal,
        headers:{Authorization:"Bearer " + token, "Content-Type":"application/json"}
      }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("error", reject);
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => {
          let result;
          try { result = JSON.parse(text); }
          catch { return reject(Error("图书馆返回无效 JSON，HTTP " + res.statusCode)); }
          if (res.statusCode !== 200 || !result || result.error)
            return reject(Error(result?.error || "HTTP " + res.statusCode));
          resolve(result);
        });
      });
      req.on("error", reject);
      req.setTimeout(60000, () => req.destroy(Error("图书馆请求超时")));
      req.end(body);
    });
  }
  // The same pinned connection policy applies to model calls. Keep the agent
  // alive through the response body, including streamed chat completions.
  function model(provider, payload) {
    if (!["deepseek","doubao"].includes(provider)) throw Error("模型无效");
    signal?.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const req=https.request({
        host,port:7000,path:"/api/ai/"+provider,method:"POST",agent,signal,
        headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"}
      },res=>{
        res.once("close",()=>agent.destroy());
        resolve(new Response(Readable.toWeb(res),{status:res.statusCode,headers:{"Content-Type":res.headers["content-type"] || ""}}));
      });
      req.on("error",error=>{ agent.destroy();reject(error); });
      req.end(JSON.stringify(payload));
    });
  }
  return {api, model, close:() => agent.destroy()};
}

function modelRequest(provider,payload,signal) {
  return openClient(undefined,signal).model(provider,payload);
}

module.exports = {openClient,modelRequest,serverHost};
