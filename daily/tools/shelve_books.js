"use strict";
const {tool, cli, ids, shelf} = require("./tool");
const {catalog} = require("./catalog");

module.exports = tool("shelve_books", "将一本或多本书放入书架，shelf:false 可下架", {ids, shelf},
  ["ids"], async ({ids, shelf = true}, api) => {
    const books = (await catalog(api)).books(ids);
    await api("shelf", {ids:books, value:shelf});
    return {ids:books, shelf};
  });
if (require.main === module) cli(module.exports);
