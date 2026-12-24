"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {spawnSync} = require("node:child_process");
const {mkdtemp, readFile, readdir, rm, stat, writeFile} = require("node:fs/promises");
const {join, dirname} = require("node:path");
const {tmpdir} = require("node:os");
const tools = require("./tools");

function fixture() {
  const bytes = Buffer.from("%PDF-测试\n");
  const items = [
    {id:"a", name:"数学", kind:"folder", parent:null, cabinet:"c", shelf:1},
    {id:"b", name:"资料", kind:"note", parent:null, cabinet:null, shelf:0},
    {id:"p", name:"课件.pdf", kind:"file", parent:"n", size:bytes.length},
    {id:"n", name:"第一章", kind:"note", parent:"a", body:"Euler 公式🌿", revision:4},
    {id:"m", name:"第二章", kind:"note", parent:"a", body:null},
    {id:"s", kind:"sticky", parent:null, body:"Euler 私人便签"}
  ];
  const calls = [];
  async function api(action, args) {
    calls.push({action, ...args});
    switch (action) {
      case "list": return {items, cabinets:[{id:"c", name:"课程"}], chunkSize:4};
      case "read": return {data:bytes.subarray(4 * args.index, 4 * args.index + 4).toString("base64")};
      case "move": return {...items.find(n => n.id === args.id), parent:args.parent, revision:args.revision+1};
      case "shelf": case "fileBooks": return {};
      case "createCabinet": return {id:"c2", name:args.name};
      case "create": return {...args, id:"new", shelf:1, revision:1};
      case "save": return {revision:args.revision+1};
      default: assert.fail("未知请求 " + action);
    }
  }
  return {items, bytes, calls, api};
}

async function tempDownloads(t) {
  const root = await mkdtemp(join(tmpdir(), "zhixu-"));
  const previous = process.env.ZHIXU_DOWNLOAD_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.ZHIXU_DOWNLOAD_DIR;
    else process.env.ZHIXU_DOWNLOAD_DIR = previous;
    await rm(root, {recursive:true, force:true});
  });
  process.env.ZHIXU_DOWNLOAD_DIR = root;
  return root;
}

test("CLI exposes six tools and rejects malformed input without opening a client", () => {
  const run = (args, input) => spawnSync(process.execPath, [join(__dirname,"tools"), ...args], {input, encoding:"utf8"});
  const schemas = JSON.parse(run([]).stdout);
  assert.equal(schemas.length, 6);
  assert.ok(schemas.every(t => t.inputSchema.additionalProperties === false));
  const bad = run(["move_document"], '{"id":"n"}');
  assert.equal(bad.status, 1);
  assert.match(JSON.parse(bad.stdout).error, /parent/);
  assert.match(JSON.parse(run(["create_book"], '{"name":"a","shelf":"false"}').stdout).error, /shelf/);
});

test("batch reads use one list, return Note text, preserve order, and omit sticky notes", async () => {
  const {api,calls} = fixture();
  const result = await tools.get_documents.execute({ids:["m","n","n"]}, api);
  assert.deepEqual(result.documents.map(n => n.body), ["","Euler 公式🌿"]);
  assert.deepEqual(calls, [{action:"list"}]);
  const all = await tools.get_documents.execute({all:true,download:false}, api);
  assert.deepEqual(all.documents.map(n => n.id), ["a","n","p","m","b"]);
  assert.deepEqual(all.documents[2].path, ["数学","第一章","课件.pdf"]);
  assert.equal(all.documents[2].shelf, true);
  assert.equal(all.documents[2].cabinet, "c");
  assert.ok(!("localPath" in all.documents[2]));
  await assert.rejects(tools.get_documents.execute({ids:["s"]}, api), /未找到/);
  await assert.rejects(tools.get_documents.execute({ids:["a"],all:true}, api), /二选一/);
});

test("automatic and explicit downloads preserve every byte and never overwrite names", async t => {
  const root = await tempDownloads(t);
  const {api,calls,bytes,items} = fixture();
  const existing = join(root,"课件.pdf");
  await writeFile(existing, "original");
  const result = await tools.get_documents.execute({ids:["a","p"],recursive:true}, api);
  const path = result.documents.find(n => n.id === "p").localPath;
  assert.deepEqual(result.errors, []);
  assert.deepEqual(calls.slice(1).map(r => r.index), [0,1,2]);
  assert.deepEqual(await readFile(path), bytes);
  assert.equal(await readFile(existing,"utf8"), "original");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  items[2].name = "../相对路径.docx";
  const files = await tools.download_files.execute({ids:["a"], recursive:true}, api);
  assert.equal(files.documents.length, 1);
  assert.equal(dirname(files.documents[0].localPath), root);
  assert.deepEqual(await readFile(files.documents[0].localPath), bytes);
});

test("corrupt downloads leave no partial files and do not block later results", async t => {
  const root = await tempDownloads(t);
  const {api,items} = fixture();
  items.push({id:"zero", parent:null, kind:"file", name:"空文件", size:0});
  const result = await tools.download_files.execute({ids:["p","zero"]}, (action,args) =>
    action === "read" && args.index === 1 ? {data:"YQ=="} : api(action,args));
  assert.equal(result.errors[0].id, "p");
  assert.deepEqual(await readdir(root), ["空文件"]);
  assert.equal(result.documents[0].id, "zero");
});

test("search maps matching children to books without disclosing bodies", async () => {
  const {api} = fixture();
  const search = args => tools.library.execute({action:"search", ...args},api);
  const result = await search({query:"eULer", cabinet:"课程", shelf:true});
  assert.deepEqual(result.books.map(n => n.id), ["a"]);
  assert.deepEqual(result.matches.map(n => n.id), ["n"]);
  assert.equal(result.matches[0].bookId, "a");
  assert.ok(!JSON.stringify(result).includes("公式"));
  assert.deepEqual((await search({bookId:"a"})).matches.map(n => n.id), ["a","n","p","m"]);
  assert.deepEqual((await search({cabinet:null})).books.map(n => n.id), ["b"]);
  assert.deepEqual((await search({shelf:false, query:"Euler"})).books, []);
});

test("move checks stale revisions, ancestry and siblings and sends the current revision", async () => {
  const {api,calls} = fixture();
  const move = args => tools.move_document.execute({id:"n", ...args}, api);
  await assert.rejects(move({parent:"p"}), /下级/);
  await assert.rejects(move({parent:"a", before:"n"}), /同级/);
  await assert.rejects(move({parent:"b", after:"m"}), /同级/);
  await assert.rejects(move({parent:"a", revision:2}), /版本/);
  assert.ok(calls.every(r => r.action === "list"));
  await move({parent:"a", after:"m"});
  assert.deepEqual(calls.at(-1), {action:"move", id:"n", parent:"a", revision:4, placement:"after", anchor:"m"});
  assert.deepEqual((await move({parent:"b"})).path, ["资料","第一章"]);
  assert.equal((await move({parent:null})).bookId, "n");
});

test("cabinet and shelf operations only accept entire books and batch their writes", async () => {
  const {api,calls} = fixture();
  const classify = args => tools.library.execute({action:"classify", ...args}, api);
  await assert.rejects(classify({ids:["a"]}), /cabinet/);
  await assert.rejects(classify({ids:["n"], cabinet:null}), /整本/);
  await assert.rejects(tools.shelve_books.execute({ids:["a","n"]}, api), /整本/);
  assert.ok(calls.every(r => r.action === "list"));
  await classify({ids:["b","a","b"], cabinet:"课程"});
  assert.deepEqual(calls.at(-1), {action:"fileBooks", ids:["b","a"], cabinet:"c"});
  await classify({ids:["a"], cabinet:null});
  assert.equal(calls.at(-1).cabinet, null);
  await tools.shelve_books.execute({ids:["a","b"]}, api);
  assert.deepEqual(calls.at(-1), {action:"shelf", ids:["a","b"], value:true});
  const cabinet = await tools.library.execute({action:"createCabinet", name:"新柜"}, api);
  assert.equal(cabinet.name, "新柜");
});

test("creation follows desktop shelf defaults and reports partial success without retry", async () => {
  const {api,calls} = fixture();
  const book = await tools.create_book.execute({name:"新书", cabinet:"课程", body:"正文"}, api);
  assert.equal(book.revision, 2);
  assert.equal(book.shelf, false);
  assert.deepEqual(calls.slice(1), [
    {action:"create", kind:"note", parent:null, name:"新书", cabinet:"c"},
    {action:"shelf", ids:["new"], value:false},
    {action:"save", id:"new", revision:1, body:"正文"}
  ]);
  await assert.rejects(tools.create_book.execute({name:"新书", kind:"folder", body:"正文"}, api), /文件夹/);
  await assert.rejects(tools.create_book.execute({name:"新书",body:"文字",shelf:true}, (action,args) => {
    if (action === "save") throw Error("超时");
    return api(action,args);
  }), e => e.partial.createdId === "new" && e.message.includes("保存正文"));
  assert.equal(calls.filter(r => r.action === "create").length, 2);
});

test("HTTPS verifies the pin before sending the token and decodes split UTF-8 responses", async t => {
  const tls = require("node:tls");
  const {Duplex} = require("node:stream");
  const {createHash} = require("node:crypto");
  const {openClient} = require("./tools/client");
  const raw = Buffer.from("test leaf");
  const pin = createHash("sha256").update(raw).digest("hex");
  const token = "t".repeat(64);
  let request = "";
  t.mock.method(tls, "connect", ({host}) => {
    const socket = new Duplex({
      read() {},
      write(data, _, done) {
        request += data.toString();
        done();
        if (!data.length || !request.endsWith('{"action":"list"}')) return;
        const response = Buffer.from('{"items":[{"name":"书籍"}]}');
        this.push(Buffer.from("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: " + response.length + "\r\n\r\n"));
        this.push(response.subarray(0, response.indexOf("书") + 1));
        this.push(response.subarray(response.indexOf("书") + 1));
        this.push(null);
      }
    });
    socket.setTimeout = () => socket;
    socket.setNoDelay = () => socket;
    socket.getPeerCertificate = () => ({
      raw, subjectaltname:"IP Address:" + host, valid_from:"2020-01-01", valid_to:"2099-01-01"
    });
    process.nextTick(() => socket.emit("secureConnect"));
    return socket;
  });
  const wrong = openClient(token + "\n" + "0".repeat(64), undefined, "192.0.2.1");
  t.after(wrong.close);
  await assert.rejects(wrong.api("list"), /指纹/);
  assert.equal(request, "");
  const client = openClient(token + "\n" + pin, undefined, "192.0.2.1");
  t.after(client.close);
  const response = await client.api("list");
  assert.equal(response.items[0].name, "书籍");
  assert.match(request, /^POST \/api\/library HTTP\/1.1/);
  assert.ok(request.includes("Authorization: Bearer " + token + "\r\n"));
});
