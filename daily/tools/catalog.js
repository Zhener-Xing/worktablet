"use strict";
const {check} = require("./tool");

async function catalog(api) {
  const {items, cabinets = [], chunkSize} = await api("list");
  const nodes = new Map();
  const children = new Map();
  for (const item of items) {
    if (!["note", "folder", "file"].includes(item.kind)) continue;
    nodes.set(item.id, item);
    if (!children.has(item.parent)) children.set(item.parent, []);
    children.get(item.parent).push(item);
  }
  function get(id) {
    check(nodes.has(id), "未找到文档 " + id);
    return nodes.get(id);
  }
  function books(ids) {
    const unique = [...new Set(ids)];
    for (const id of unique) check(get(id).parent === null, "只能操作整本书，请使用 bookId 代替 " + id);
    return unique;
  }
  function cabinetId(key) {
    if (key === null) return null;
    const matches = cabinets.filter(c => c.id === key || c.name === key);
    check(matches.length === 1, "未找到唯一书柜 " + key);
    return matches[0].id;
  }
  function pathTo(item) {
    const path = [];
    while (item) {
      check(path.length < nodes.size, "图书馆存在循环层级");
      path.push(item);
      item = item.parent === null ? null : get(item.parent);
    }
    return path.reverse();
  }
  function describe(item) {
    const path = pathTo(item);
    const book = path[0];
    const {id, name, kind, parent, revision, updated, size} = item;
    return {id, name, kind, parent, revision, updated, size, path:path.map(n => n.name),
      bookId:book.id, cabinet:book.cabinet ?? null, shelf:!!book.shelf};
  }
  // The list is sorted by sibling order, not depth. Walk it in tree order.
  function select({ids, all = false, recursive = false}) {
    const stack = (all ? [...(children.get(null) || [])] : ids.map(get)).reverse();
    const selected = new Set();
    while (stack.length) {
      const item = stack.pop();
      if (selected.has(item)) continue;
      selected.add(item);
      if (all || recursive) {
        const group = children.get(item.id) || [];
        for (let i = group.length - 1; i >= 0; i--) stack.push(group[i]);
      }
    }
    return [...selected];
  }
  return {get, books, cabinetId, cabinets:cabinets.map(({id,name}) => ({id,name})),
    pathTo, describe, select, chunkSize};
}

module.exports = {catalog};
