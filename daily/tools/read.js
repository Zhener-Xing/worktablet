"use strict";
const {mkdir, open, link, unlink, lstat} = require("node:fs/promises");
const {randomUUID} = require("node:crypto");
const {join, resolve, extname} = require("node:path");
const {catalog} = require("./catalog");
const {check, ids} = require("./tool");

const selection = {
  ids,
  recursive:{type:"boolean", description:"包括选中条目的全部下级"},
  all:{type:"boolean", description:"读取全馆，和 ids 二选一"}
};

async function publish(temp, dir, name) {
  const safe = name.replace(/[\/\\:\x00-\x1f\x7f]/g, "_").replace(/^\.+/, "_") || "document";
  const ext = extname(safe);
  const suffix = Buffer.byteLength(ext) <= 32 ? ext : "";
  let base = safe.slice(0, safe.length - suffix.length);
  while (Buffer.byteLength(base) > 200) base = Array.from(base).slice(0, -1).join("");
  for (let i = 0; ; i++) {
    const path = join(dir, base + (i ? " (" + i + ")" : "") + suffix);
    try {
      // Atomic publication without replacing another download or following a symlink.
      await link(temp, path);
      return path;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

async function download(api, {id, name, size}, chunkSize, directory) {
  check(Number.isSafeInteger(chunkSize) && chunkSize > 0 && Number.isSafeInteger(size) && size >= 0,
    "原件大小或分块大小无效");
  const dir = resolve(directory || process.env.ZHIXU_DOWNLOAD_DIR || join(__dirname, "../downloads"));
  await mkdir(dir, {recursive:true, mode:0o700});
  check((await lstat(dir)).isDirectory(), "下载目录不能是符号链接");
  const temp = join(dir, "." + randomUUID() + ".part");
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      for (let index = 0; index * chunkSize < size; index++) {
        const {data} = await api("read", {id, index});
        const bytes = Buffer.from(data, "base64");
        check(bytes.length === Math.min(chunkSize, size - index * chunkSize) &&
          bytes.toString("base64") === data, "原件分块损坏或不完整，序号 " + index);
        await file.writeFile(bytes);
      }
      check((await file.stat()).size === size, "下载不完整");
    } finally {
      await file.close();
    }
    return await publish(temp, dir, name);
  } finally {
    await unlink(temp);
  }
}

async function read(input, api, filesOnly = false) {
  check(!!input.all !== !!input.ids, "请指定 ids 或 all:true，二选一");
  const tree = await catalog(api);
  const selected = tree.select(input);
  if (filesOnly && !input.recursive && !input.all)
    check(selected.every(n => n.kind === "file"), "请传入原件 ID，下载书内原件请指定 recursive:true");
  const documents = [], errors = [];
  for (const item of selected) {
    if (filesOnly && item.kind !== "file") continue;
    const doc = tree.describe(item);
    if (item.kind === "note") doc.body = item.body ?? "";
    if (item.kind === "file" && input.download !== false) {
      try { doc.localPath = await download(api, item, tree.chunkSize); }
      catch (e) { errors.push({id:item.id, error:e.message}); continue; }
    }
    documents.push(doc);
  }
  return {documents, errors};
}

module.exports = {selection, read, download};
