"use strict";
const {tool, cli, check, ids, name, cabinet, shelf} = require("./tool");
const {catalog} = require("./catalog");

module.exports = tool("library", "查书、查下级文档、建书柜或批量归类整本书", {
  action:{type:"string", enum:["search","createCabinet","classify"],
    description:"search 可传 query、cabinet、shelf、bookId。createCabinet 需要 name。classify 需要整本书的 ids 和 cabinet。"},
  query:{type:"string", description:"搜索标题和 Note 正文"},
  cabinet, shelf, ids, name,
  bookId:{type:"string", description:"只查一本书，列出书内条目"}
}, ["action"], async ({action, ...args}, api) => {
  const fields = {search:["query","cabinet","shelf","bookId"], createCabinet:["name"], classify:["ids","cabinet"]};
  check(Object.keys(args).every(k => fields[action].includes(k)), action + " 可用参数为 " + fields[action].join(", "));
  if (action === "createCabinet") {
    check(args.name, "请指定书柜名称 name");
    const {id, name} = await api("createCabinet", {name:args.name.trim()});
    return {id, name};
  }
  if (action === "classify")
    check(args.ids && args.cabinet !== undefined, "请指定书本 ids 和目标 cabinet，移出书柜请显式传 null");
  const tree = await catalog(api);
  const target = args.cabinet === undefined ? undefined : tree.cabinetId(args.cabinet);
  if (action === "classify") {
    const ids = tree.books(args.ids);
    await api("fileBooks", {ids, cabinet:target});
    return {ids, cabinet:target};
  }

  const query = (args.query || "").trim().toLowerCase();
  const books = [], matches = [];
  const selected = args.bookId === undefined ? {all:true} : {ids:tree.books([args.bookId]), recursive:true};
  let book, include;
  for (const item of tree.select(selected)) {
    if (item.parent === null) {
      book = item;
      include = (target === undefined || (book.cabinet ?? null) === target) &&
        (args.shelf === undefined || !!book.shelf === args.shelf);
    }
    if (!include) continue;
    if (query && !item.name.toLowerCase().includes(query) && !item.body?.toLowerCase().includes(query)) continue;
    if (books.at(-1)?.id !== book.id) books.push(tree.describe(book));
    if (query || args.bookId !== undefined) matches.push(tree.describe(item));
  }
  return {cabinets:tree.cabinets, books, matches};
});
if (require.main === module) cli(module.exports);
