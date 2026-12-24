"use strict";
const {tool, cli} = require("./tool");
const {read, selection} = require("./read");

module.exports = tool("download_files", "按 ID 下载 PDF、Word、PPT 等原件，返回本机路径",
  selection, [], (input, api) => read(input, api, true));
if (require.main === module) cli(module.exports);
