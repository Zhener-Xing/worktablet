"use strict";
const {tool, cli} = require("./tool");
const {read, selection} = require("./read");

module.exports = tool("get_documents", "单篇或批量读取 Note 正文和目录信息，默认自动下载文件原件", {
  ...selection, download:{type:"boolean", description:"设为 false 时只返回文件元数据，仍返回 Note 正文"}
}, [], read);
if (require.main === module) cli(module.exports);
