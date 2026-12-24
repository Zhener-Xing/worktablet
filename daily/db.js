"use strict";
const mysql = require("mysql2/promise");
const { randomUUID } = require("node:crypto");
const { statfs } = require("node:fs/promises");
const chunkSize = 2 * 1024 * 1024;
const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || "127.0.0.1", port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER, password: process.env.MYSQL_PASSWORD,
  database: process.env.MYSQL_DATABASE || "daily01", charset: "utf8mb4", connectionLimit: 5
});

class InputError extends Error {}
function check(condition, message = "请求内容不正确") {
  if (!condition) throw new InputError(message);
}
function title(name) {
  check(typeof name === "string" && name.trim() && name.length <= 255 && !/[\x00-\x1f]/.test(name), "名称须为 1 到 255 个字符");
  return name.trim();
}
function body(text) {
  check(typeof text === "string" && Buffer.byteLength(text) <= 4 * 1024 * 1024, "笔记内容不能超过 4 MB");
  return text;
}
function position(p) {
  check(p && [p.x,p.y,p.z].every(Number.isFinite) && /^#[0-9a-f]{6}$/i.test(p.color));
  return JSON.stringify({x:p.x, y:p.y, z:p.z, color:p.color});
}
const visible = "kind IN ('folder','file','note')";
const fields = "id,parent_id AS parent,cabinet_id AS cabinet,kind,name,on_shelf AS shelf,sort_order AS sortOrder,byte_size AS size,revision,updated_at AS updated,body,position_json AS pos";
async function checkSpace(size) {
  // MySQL and its binary logs share the server volume. Reserve room for both and undo pages.
  const stats = await statfs(process.env.DAILY_VOLUME || "/");
  check(stats.bavail * stats.bsize > 512 * 1024 ** 2 + 3 * size, "云服务器剩余空间不足，请扩容后重试");
}
async function mutation(conn, req) {
  const {action,id,parent} = req;
  const sql = async (q, args=[]) => (await conn.execute(q,args))[0];
  const item = async key => (await sql("SELECT " + fields + " FROM library_items WHERE id=?", [key]))[0];
  const parentItem = async key => {
    if (key === null) return null;
    check(typeof key === "string" && key.length <= 64);
    const p = await item(key);
    check(p && ["note","folder","file"].includes(p.kind), "上级已不存在，请刷新");
    return p;
  };
  async function cabinet(key) {
    check(typeof key === "string" && key.length <= 64);
    const row = await item(key);
    check(row?.kind === "cabinet", "书柜已不存在，请刷新");
    return row;
  }
  if (["createCabinet","renameCabinet","deleteCabinet"].includes(action)) {
    const current = action === "createCabinet" ? null : await cabinet(id);
    if (current) check(current.revision === req.revision, "书柜已更改，请刷新");
    if (action === "deleteCabinet") {
      await sql("UPDATE library_items SET cabinet_id=NULL,updated_at=updated_at WHERE cabinet_id=?", [id]);
      await sql("DELETE FROM library_items WHERE id=? AND kind='cabinet'", [id]);
      return {};
    }
    const name = title(req.name), key = current?.id ?? randomUUID();
    const duplicate = await sql("SELECT id FROM library_items WHERE kind='cabinet' AND name=? AND id<>?", [name,key]);
    check(!duplicate.length && !["全部图书","未分类"].includes(name), "已有同名书柜，请换个名称");
    if (current) await sql("UPDATE library_items SET name=?,revision=revision+1 WHERE id=?", [name,key]);
    else await sql("INSERT INTO library_items (id,kind,name) VALUES (?,'cabinet',?)", [key,name]);
    return item(key);
  }
  if (action === "fileBooks") {
    const target = req.cabinet;
    if (target !== null) await cabinet(target);
    check(Array.isArray(req.ids) && req.ids.length);
    for (const key of new Set(req.ids)) {
      const book = await parentItem(key);
      check(book.parent === null, "只能将整本书放入书柜");
      // Classification never changes the Note revision or the book's edit date.
      await sql("UPDATE library_items SET cabinet_id=?,updated_at=updated_at WHERE id=?", [target,key]);
    }
    return {};
  }
  if (action === "create") {
    const {kind} = req;
    check(["note","folder","upload","sticky"].includes(kind));
    const key = randomUUID();
    if (kind === "sticky") {
      await sql("INSERT INTO library_items (id,kind,body,position_json) VALUES (?,'sticky','',?)",[key,position(req.pos)]);
    } else {
      await parentItem(parent);
      const target = req.cabinet ?? null;
      if (target !== null) {
        check(parent === null, "只能将整本书放入书柜");
        await cabinet(target);
      }
      const size = kind === "upload" ? req.size : 0;
      check(Number.isSafeInteger(size) && size >= 0 && size <= 1024 ** 3, "单文件最大 1 GB");
      if (kind === "upload") await checkSpace(size);
      await sql("INSERT INTO library_items (id,parent_id,kind,name,byte_size,on_shelf,cabinet_id) VALUES (?,?,?,?,?,?,?)",
        [key,parent,kind,title(req.name),size,parent === null && kind !== "upload",target]);
    }
    return item(key);
  }
  if (action === "shelf") {
    check(Array.isArray(req.ids) && req.ids.length && req.ids.every(x=>typeof x === "string") && typeof req.value === "boolean");
    for (const key of new Set(req.ids)) {
      const book = await parentItem(key);
      check(book.parent === null,"只能整本放入或移出书架");
      await sql("UPDATE library_items SET on_shelf=? WHERE id=?", [req.value,key]);
    }
    return {};
  }
  check(typeof id === "string");
  const row = await item(id);
  check(row && row.kind !== "part" && row.kind !== "cabinet", "内容已不存在，请刷新");
  if (action === "part") {
    check(row.kind === "upload" && Number.isSafeInteger(req.index) && req.index >= 0 && typeof req.data === "string");
    const data = Buffer.from(req.data,"base64");
    check(data.length > 0 && data.length === Math.min(chunkSize, row.size - req.index * chunkSize), "分块大小异常");
    await checkSpace(data.length);
    await sql("INSERT INTO library_items (id,parent_id,kind,part_no,payload) VALUES (?,?,'part',?,?)",
      [randomUUID(),id,req.index,data]);
    await sql("UPDATE library_items SET updated_at=NOW(3) WHERE id=?", [id]);
    return {};
  }
  if (action === "finish") {
    check(row.kind === "upload");
    const [parts] = await sql("SELECT COUNT(*) AS n FROM library_items WHERE parent_id=? AND kind='part'",[id]);
    check(parts.n === Math.ceil(row.size / chunkSize), "文件未上传完整");
    await sql("UPDATE library_items SET kind='file',on_shelf=(parent_id IS NULL) WHERE id=?", [id]);
    return item(id);
  }
  if (action === "abort") {
    check(row.kind === "upload");
    await sql("DELETE FROM library_items WHERE parent_id=? AND kind='part'",[id]);
    await sql("DELETE FROM library_items WHERE id=?",[id]);
    return {};
  }
  if (action === "delete") {
    const ids = [id];
    for (let i=0; i<ids.length; i++) {
      const children = await sql("SELECT id FROM library_items WHERE parent_id=? AND kind!='part'",[ids[i]]);
      for (const child of children) ids.push(child.id);
    }
    check(ids.length === req.count, "下级数量已改变，请刷新后再删除");
    for (const key of ids.reverse()) {
      await sql("DELETE FROM library_items WHERE parent_id=? AND kind='part'",[key]);
      await sql("DELETE FROM library_items WHERE id=?",[key]);
    }
    return {};
  }
  check(row.revision === req.revision, "内容已在别处修改，请复制未保存的文字再刷新");
  if (action === "save") {
    check(["note","sticky"].includes(row.kind));
    const pos = row.kind === "sticky" ? position(req.pos) : null;
    await sql("UPDATE library_items SET body=?,position_json=?,revision=revision+1 WHERE id=?", [body(req.body),pos,id]);
  } else {
    await parentItem(id);
    if (action === "rename") {
      await sql("UPDATE library_items SET name=?,revision=revision+1 WHERE id=?", [title(req.name),id]);
    } else if (action === "move") {
      let ancestor = await parentItem(parent);
      while (ancestor) {
        check(ancestor.id !== id, "不能移到自己或自己的下级");
        ancestor = await parentItem(ancestor.parent);
      }
      // The client specifies a sibling, not an index in a filtered shelf.
      // Resolve the destination and write the whole order under the same lock.
      const {anchor=null, placement="end"} = req;
      const siblings = await sql("SELECT id,sort_order FROM library_items WHERE parent_id <=> ? AND " +
        visible + " AND id<>? ORDER BY sort_order,created_at,id", [parent,id]);
      let index = siblings.length;
      if (placement !== "end") {
        check(["before","after"].includes(placement) && typeof anchor === "string");
        index = siblings.findIndex(s=>s.id===anchor);
        check(index >= 0, "目标位置已改变，请刷新后重试");
        if (placement === "after") index++;
      } else check(anchor===null);
      siblings.splice(index,0,{id});
      const onShelf = parent === null && (row.parent !== null || !!row.shelf);
      await sql("UPDATE library_items SET parent_id=?,cabinet_id=?,on_shelf=?,sort_order=?,revision=revision+1 WHERE id=?",
        [parent,parent === null ? row.cabinet : null,onShelf,index,id]);
      for (const [i,sibling] of siblings.entries()) {
        if (sibling.id !== id && sibling.sort_order !== i) {
          await sql("UPDATE library_items SET sort_order=?,updated_at=updated_at WHERE id=?",[i,sibling.id]);
        }
      }
      return {...await item(id),siblings:siblings.map(s=>s.id)};
    } else throw new InputError("不支持的操作");
  }
  return item(id);
}

async function request(req) {
  if (req.action === "list") {
    const [rows] = await pool.query("SELECT " + fields + " FROM library_items WHERE " + visible + " OR kind IN ('sticky','cabinet') ORDER BY sort_order,created_at,id");
    return {items:rows.filter(r=>r.kind!=="cabinet"),cabinets:rows.filter(r=>r.kind==="cabinet"),chunkSize};
  }
  if (req.action === "read") {
    check(typeof req.id === "string" && Number.isSafeInteger(req.index) && req.index>=0);
    const [rows] = await pool.execute("SELECT p.payload FROM library_items p JOIN library_items f ON f.id=p.parent_id WHERE f.id=? AND f.kind='file' AND p.part_no=?", [req.id,req.index]);
    check(rows.length, "原件不存在或下载中断");
    return {data:rows[0].payload.toString("base64")};
  }
  const conn = await pool.getConnection();
  try {
    // Serialize hierarchy writes across connections so concurrent moves cannot create a cycle.
    const [[{locked}]] = await conn.query("SELECT GET_LOCK('daily01.library',10) AS locked");
    check(locked === 1, "服务器繁忙，请重试");
    await conn.beginTransaction();
    if (req.action === "clean") {
      await conn.query("DELETE u,p FROM library_items u LEFT JOIN library_items p ON p.parent_id=u.id AND p.kind='part' WHERE u.kind='upload' AND u.updated_at < NOW() - INTERVAL 1 DAY");
      await conn.commit();
      return {};
    }
    const result = await mutation(conn,req);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    try { await conn.query("SELECT RELEASE_LOCK('daily01.library')"); }
    finally { conn.release(); }
  }
}
module.exports = {request,InputError,pool};
