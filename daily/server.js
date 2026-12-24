"use strict";
require("dotenv").config();
const express = require("express");
const https = require("node:https");
const fs = require("node:fs");
const {timingSafeEqual} = require("node:crypto");
const db = require("./db");
const app = express();
const secret = process.env.DAILY_TOKEN;
if (!secret || secret.length < 40) throw Error("Set DAILY_TOKEN first");
const bearer = Buffer.from("Bearer " + secret);
app.disable("x-powered-by");
function authorize(req,res,next) {
  res.setHeader("Cache-Control","no-store");
  const given = Buffer.from(req.get("Authorization") || "");
  if (given.length !== bearer.length || !timingSafeEqual(given,bearer)) return res.status(401).json({error:"设备未授权"});
  next();
}
app.post("/api/ai/:provider", authorize, express.json({limit:"15mb",inflate:false}), require("./ai").modelGateway());
app.post("/api/library", authorize, express.json({limit:"10mb"}), async (req,res,next) => {
  try { res.json(await db.request(req.body)); } catch (e) { next(e); }
});
app.use((err,req,res,next)=>{
  if (req.path.startsWith("/api/ai/")) return res.status(err.status===413 ? 413 : 400).json({error:"模型请求无效"});
  if (err instanceof db.InputError) return res.status(400).json({error:err.message});
  console.error("library error",err.code || err.type || err.name);
  res.status(500).json({error:"云端操作失败，请稍后重试"});
});
const port = Number(process.env.PORT || 7000);
if (process.env.DAILY_CERT && process.env.DAILY_KEY) {
  https.createServer({cert:fs.readFileSync(process.env.DAILY_CERT),key:fs.readFileSync(process.env.DAILY_KEY)},app).listen(port,"0.0.0.0");
} else {
  app.use(express.static("public"));
  app.listen(port,"127.0.0.1");
}
const cleanup = () => db.request({action:"clean"}).catch(e=>console.error("cleanup",e.code));
cleanup();
setInterval(cleanup,3600000).unref();
