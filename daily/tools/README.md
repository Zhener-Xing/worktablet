# 知序图书馆工具

六个独立脚本仍按原有方式读取、下载和管理文稿。需要整本 PDF 解析、向量检索或长期记忆时，使用 [知序 Agent](../../agent/README.md)。

在 worktablet 根目录使用 Node.js 运行。工具通过桌面版已有的 HTTPS `POST /api/library` 接口访问云端，复用本机 `~/Library/Application Support/ZhixuLibrary/client.config` 和同目录的 `server.host`。无需启动桌面应用、安装依赖或部署新服务。仅覆盖图书馆中的 Note、文件夹和文件，不含便签或仅存于工作台本机的文稿。

## 先找书，再读文档

```sh
node daily/tools library '{"action":"search"}'
node daily/tools library '{"action":"search","query":"微积分"}'
node daily/tools library '{"action":"search","bookId":"书本ID"}'
```

第一条返回 `cabinets` 和 `books`。后两条还会在 `matches` 中列出命中的条目，含路径、版本号、条目 `id` 和所属书的 `bookId`。下文的 ID 占位符替换为实际返回值。搜索匹配名称和 Note 正文，忽略大小写。可用 `cabinet`（书柜 ID、完整柜名或表示未分类的 `null`）和 `shelf`（是否已上架）筛选。未建立原件全文索引。

```sh
node daily/tools get_documents '{"ids":["文档ID"]}'
node daily/tools get_documents '{"ids":["Note的ID","文件ID"]}'
node daily/tools get_documents '{"ids":["书本ID"],"recursive":true}'
node daily/tools get_documents '{"all":true,"download":false}'
```

每次只请求一次 `list`，从服务端返回的全馆目录和 Note 正文中选取目标。返回的 `documents` 里，Note 有纯文本 `body`，文件默认下载原件并给出绝对路径 `localPath`，文件夹只有目录信息。设置 `download:false` 仍会读取正文。指定 `recursive:true` 可一并读取全部下级。重复 ID 会去重。全馆模式使用 `all:true`，不要同时传 `ids`。

## 只下载原件

```sh
node daily/tools download_files '{"ids":["PDF的ID","PPT的ID"]}'
node daily/tools download_files '{"ids":["书本ID"],"recursive":true}'
ZHIXU_DOWNLOAD_DIR="$HOME/Downloads/知序" node daily/tools download_files '{"all":true}'
```

第三条会下载全馆原件。两个读取工具默认保存到 `daily/downloads/`，此目录已被 Git 忽略。通过 `read` 依序下载各块，逐块检查编码和字节数，最后核对总长度。同名文件自动编号。单个下载失败时清理该临时文件，继续处理其余原件，失败详情放在 `errors`。原件保留原始格式，不提取 PDF、Word、PPT 内的文字。

## 改动云端内容

以下命令会实际写入图书馆。在桌面端先保存编辑，操作后按 ⌘R 刷新。

```sh
node daily/tools library '{"action":"createCabinet","name":"课程"}'
node daily/tools create_book '{"name":"微积分","cabinet":"课程","body":"第一章"}'
node daily/tools create_book '{"name":"参考资料","kind":"folder","shelf":true}'
node daily/tools library '{"action":"classify","ids":["书本ID1","书本ID2"],"cabinet":"课程"}'
node daily/tools library '{"action":"classify","ids":["书本ID"],"cabinet":null}'
node daily/tools shelve_books '{"ids":["书本ID1","书本ID2"]}'
node daily/tools shelve_books '{"ids":["书本ID"],"shelf":false}'
```

- 新书默认是未上架的 Note，支持最多 4 MiB 的初始纯文字。服务端创建顶层条目时会自动上架，工具按需再请求下架和保存正文。若后续请求失败，结果中的 `createdId` 可用于核对已创建的书。网络超时后先查书，避免重复创建。
- 归类和上架只接收整本书的 ID。归类不会改变上架状态，移出书柜使用 `cabinet:null`。下架保留馆内原件。

```sh
node daily/tools move_document '{"id":"文档ID","parent":"新上级ID"}'
node daily/tools move_document '{"id":"文档ID","parent":"新上级ID","before":"目标同级ID","revision":3}'
node daily/tools move_document '{"id":"文档ID","parent":null}'
```

移动会带上整个分支。默认放在末尾，可选 `before` 或 `after`。提供查找时的 `revision` 可拒绝移动后来已变更的条目。下级移到顶层会独立成书并上架，顶层书移到其他条目下后归属新书。顶层跨柜排序请先归类到同一书柜。

## 接入其他程序

`node daily/tools` 输出六项工具的 `name`、`description` 和 `inputSchema`。运行 `node daily/tools get_documents --help` 查看单项定义。每个脚本均可独立调用，支持 JSON 参数或标准输入。重要正文建议从标准输入传入，避免留在命令历史中。

```sh
printf '%s' '{"action":"search","shelf":true}' | node daily/tools/library.js
```

标准输出为一份 JSON。整体错误包含 `error`，部分下载失败包含非空 `errors`，两种情况退出码均为 1。Node.js 程序也可直接调用模块。以下示例在项目根目录以 CommonJS 运行。

```js
const tools = require("./daily/tools");
async function readBook(bookId) {
  return tools.get_documents.execute({ids:[bookId], recursive:true});
}
```

在根目录运行 `npm --prefix daily test` 进行离线测试。测试使用模拟响应和临时目录，不写入真实云库。
