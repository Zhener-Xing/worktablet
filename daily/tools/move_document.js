"use strict";
const {tool, cli, check} = require("./tool");
const {catalog} = require("./catalog");

module.exports = tool("move_document", "移动一个条目及其下级，默认排在目标末尾", {
  id:{type:"string", description:"待移动条目 ID"},
  parent:{type:["string","null"], description:"新上级 ID，null 表示独立成书"},
  before:{type:"string", description:"插入到目标同级条目 ID 之前"},
  after:{type:"string", description:"插入到目标同级条目 ID 之后"},
  revision:{type:"number", description:"可指定查找时的版本号，防止移动已变更的文档"}
}, ["id","parent"], async ({id, parent, before, after, revision}, api) => {
  check(before === undefined || after === undefined, "before 和 after 不能同时指定");
  const tree = await catalog(api);
  const node = tree.get(id);
  check(revision === undefined || revision === node.revision, "文档版本已变更，请重新查找");
  if (parent !== null)
    check(!tree.pathTo(tree.get(parent)).includes(node), "不能移到自己或自己的下级");
  const anchor = before ?? after ?? null;
  if (anchor !== null) {
    const target = tree.get(anchor);
    check(anchor !== id && target.parent === parent, "定位条目必须是目标位置的其他同级条目");
    if (parent === null) check(target.cabinet === node.cabinet, "跨柜排序请先将书归入同一书柜");
  }
  const placement = before !== undefined ? "before" : after !== undefined ? "after" : "end";
  const moved = await api("move", {id, parent, anchor, placement, revision:node.revision});
  return tree.describe(moved);
});
if (require.main === module) cli(module.exports);
