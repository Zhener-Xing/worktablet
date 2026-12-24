"use strict";
const tools = [
  require("./get_documents"), require("./download_files"), require("./move_document"),
  require("./library"), require("./shelve_books"), require("./create_book")
];
if (require.main === module) {
  const [name, ...args] = process.argv.slice(2);
  if (!name || name === "--help") console.log(JSON.stringify(tools, null, 2));
  else require("./tool").cli(tools.find(t => t.name === name), args);
}
module.exports = Object.fromEntries(tools.map(t => [t.name, t]));
