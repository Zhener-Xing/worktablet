"use strict";
const {tool, cli, check, name, cabinet, shelf} = require("./tool");
const {catalog} = require("./catalog");

module.exports = tool("create_book", "在图书馆新建一本书，默认创建未上架的 Note", {
  name, cabinet, shelf,
  kind:{type:"string", enum:["note","folder"]},
  body:{type:"string", description:"Note 的初始纯文字正文"}
}, ["name"], async ({name, kind = "note", cabinet = null, shelf = false, body}, api) => {
  if (body !== undefined) {
    check(kind === "note", "文件夹不能设置正文");
    check(Buffer.byteLength(body) <= 4 * 1024 ** 2, "笔记内容不能超过 4 MiB");
    check(Buffer.byteLength(JSON.stringify(body)) + 256 < 10 * 1024 ** 2, "正文编码后超过请求限制");
  }
  const target = cabinet === null ? null : (await catalog(api)).cabinetId(cabinet);
  const book = await api("create", {parent:null, kind, name:name.trim(), cabinet:target});
  const result = {id:book.id, name:book.name, kind, revision:book.revision, cabinet:target, shelf:!!book.shelf};
  // Existing servers shelf every new root. Keep the desktop library default.
  let step = "设置上架状态";
  try {
    if (result.shelf !== shelf) {
      await api("shelf", {ids:[book.id], value:shelf});
      result.shelf = shelf;
    }
    if (body) {
      step = "保存正文";
      const saved = await api("save", {id:book.id, revision:book.revision, body});
      result.revision = saved.revision;
    }
    return result;
  } catch (error) {
    const failure = Error("书本已创建，" + step + "未确认，请先检查该书，勿重复新建。" + error.message);
    failure.partial = {createdId:book.id};
    throw failure;
  }
});
if (require.main === module) cli(module.exports);
