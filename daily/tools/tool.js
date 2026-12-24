"use strict";
const {openClient} = require("./client");

const ids = {type:"array", items:{type:"string", minLength:1}, minItems:1, description:"一个或多个条目 ID"};
const cabinet = {type:["string","null"], description:"书柜 ID 或完整名称，null 表示未分类"};
const shelf = {type:"boolean", description:"是否上架"};
const name = {type:"string", minLength:1, maxLength:255, description:"名称，最多 255 个字符"};

function check(ok, message) {
  if (!ok) throw Error(message);
}

function validate(schema, input) {
  check(input && typeof input === "object" && !Array.isArray(input), "参数须为 JSON 对象");
  for (const key of schema.required) check(Object.hasOwn(input, key), "缺少参数 " + key);
  for (const [key, value] of Object.entries(input)) {
    check(Object.hasOwn(schema.properties, key), "未知参数 " + key);
    const rule = schema.properties[key];
    const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    check([].concat(rule.type).includes(type), "参数类型错误 " + key);
    if (rule.enum) check(rule.enum.includes(value), key + " 可选值为 " + rule.enum.join(", "));
    if (type === "number" && rule.minimum !== undefined) check(Number.isSafeInteger(value) && value >= rule.minimum, key + " 超出范围");
    if (type === "array") check(value.length && value.every(id => typeof id === "string" && id.trim()), "需要非空 ID 列表");
    if (rule === name) check(value.trim() && value.length <= name.maxLength && !/[\x00-\x1f]/.test(value), "名称无效");
  }
}

function tool(name, description, properties, required, run) {
  const inputSchema = {type:"object", properties, required, additionalProperties:false};
  return {
    name, description, inputSchema,
    async execute(input, api) {
      validate(inputSchema, input);
      if (api) return run(input, api);
      const client = openClient();
      try { return await run(input, client.api); }
      finally { client.close(); }
    }
  };
}

async function cli(selected, args = process.argv.slice(2)) {
  try {
    check(selected, "工具名称无效，运行 node daily/tools 查看列表");
    if (args[0] === "--help") return console.log(JSON.stringify(selected, null, 2));
    check(args.length <= 1, "请通过一个 JSON 参数或标准输入传参");
    let raw = args[0];
    if (raw === undefined && !process.stdin.isTTY) {
      raw = "";
      process.stdin.setEncoding("utf8");
      for await (const part of process.stdin) raw += part;
    }
    let input;
    try { input = JSON.parse(raw ?? "{}"); }
    catch { throw Error("参数不是有效的 JSON"); }
    const result = await selected.execute(input);
    console.log(JSON.stringify(result));
    if (result.errors?.length) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({error:error.message, ...error.partial}));
    process.exitCode = 1;
  }
}

module.exports = {tool, cli, check, validate, ids, cabinet, shelf, name};
