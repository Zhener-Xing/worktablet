# worktablet Agent 第三阶段

按 ⌘⇧J 打开对话，直接说明需求。助手会选择合适的工具。多步骤整理可以自动生成计划并在本机保存进度，点「＋」再选「查看任务」即可查看或继续执行。

在桌宠旁的常驻输入框直接输入问题并按回车。双击桌宠或按 ⌘⇧J 可展开完整对话。气泡会流式显示 DeepSeek 的回答，同步排版 Markdown 和 LaTeX，点右上角的复制图标可保留源码。圈画后会在输入框旁提示选区数量，提交问题时会附上选区。可以试试「找出图书馆里有关极限的 Note，按书名列出结论和出处」。要开始无选区的新对话，请先关闭已有问答窗。

## 整本 PDF 和向量检索

1. 点「＋」再选「导入 PDF」，选定本机文稿后开始逐页解析。也可以在提问窗口输入「在图书馆找《微积分》，给书内的 PDF 和 Note 建立索引」。图书馆 PDF 下载到临时目录，处理后清理临时副本。
2. 文字层由 macOS PDFKit 提取。疑似扫描页、乱码页可发送给豆包识别，可能产生费用。开启自动允许后直接发送。拒绝后仍能查已提取的文字。公式密集的文稿建议在导入时勾选用豆包逐页转写，文字层无法可靠还原排版和 LaTeX。
3. 可以问「找出讨论单调性的段落，引用书名和页码」或「读第 36 页，给我原公式」。按 PDF 实际顺序从第 1 页计数，可能与印刷页码有差异。导入时会处理整本，回答时按需检索片段或回读单页。单次回答可能只覆盖部分内容。
4. 关闭后可再次按书名查询。说「列出本机资料索引」可查看已导入文稿。说「删除《微积分》的本机索引」会移除该文稿的页文及向量，保留原件。

索引是本机快照。更改本机文件后重新导入，图书馆文件变化后再次要求建索引。相同路径和内容的本机 PDF 会复用结果，图书馆资料按版本等信息复用。改名或移动本机文件会生成独立索引。已提交的部分结果含待识别页时，重新导入相同文件可继续，先前成功的视觉页会复用。连续三次识别失败或单书识图超过约 45 分钟时，会保存进度并列出待处理页。手动停止或崩溃时，尚未提交的本书进度会丢失，之前提交的版本保留。

[Knowledge.swift](Knowledge.swift) 使用系统的中英文向量模型，中文结合分词后的词向量与句向量。[store.js](store.js) 按页切成最多 360 个字符的片段，相邻片段重叠 60 个字符，以余弦相似度和关键字匹配选取最多 8 个结果。归一化只影响检索，原文按页保留。系统缺少对应语言模型时仍可按文字匹配。扫描页检测可能遗漏带文字的图表，复杂公式请对照原件。

## 长期记忆

说「记住我喜欢先看例题」「把这个偏好改成先给结论」「你记住了哪些事」「忘记刚才的偏好」。写入、修改和删除使用本机授权设置。保存的偏好和事实跨会话保留。每次提问自动带上最近 5 条偏好和最多 4 条相关事实，模型也可以按需查询。不要保存密钥或密码。

记忆、分页原文和向量共用本机 SQLite 文件 `~/Library/Application Support/ZhixuLibrary/agent-v2/index.sqlite`，文件权限为 `0600`，未单独加密。命令行可通过 `ZHIXU_AGENT_DIR` 指定独立目录。删除记忆或索引不会撤回已发出的请求，当前窗口仍可能有历史对话，关闭窗口后清空本轮对话。

## 识别和提问

- 框选松手或结束圈画时，客户端按笔迹和遮挡关系裁出可见内容，发给豆包。框选自动复制，圈画后可在提问面板点右上角的复制图标。公式直接保留 LaTeX 源码，例如 `$$\frac{x^2+1}{y}$$`。单独识别到这里结束。
- 提交问题后，DeepSeek 收到问题、选区文字和来源、当前文档标识、相关记忆、当前窗口最近六轮问答，以及本轮调用工具取得的结果。结果可能含 Note 正文、PDF 页文、目录信息或下载路径。只导入本机 PDF 不调用 DeepSeek。
- 桌面端可在「＋」菜单切换「自动允许所有工具调用」，适用于普通问答、整本 PDF 识别、长任务和恢复执行。开启后可直接读写、下载和发送扫描页。关闭后「允许一次」只批准当前调用。设备上的选项不影响命令行或其他设备。「停止」取消后续处理。已发出的请求或已完成的写入无法撤回，遇到超时或中断先核对图书馆。

## 已接入的工具

共 20 个工具。复用 [daily/tools](../daily/tools/README.md) 的六个工具，另外接入记忆、索引、笔记编辑和工作台操作。权限由 [tools.js](tools.js) 和 [knowledge.js](knowledge.js) 检查。

| 工具 | 行为 | 关闭自动允许时的确认条件 |
| --- | --- | --- |
| `library` | 查书、列出书内条目、建书柜、批量归类 | 建柜或归类 |
| `get_documents` | 按 ID 读取 Note 正文或文件信息，可递归 | `all:true` 或 `download:true` |
| `download_files` | 下载 PDF 等原件 | 每次下载，`all:true` 还需全馆权限 |
| `move_document` | 按位置及版本移动文档 | 每次写入 |
| `shelve_books` | 整本上架或下架 | 每次写入 |
| `create_book` | 新建书本，可带正文 | 每次写入 |
| `memory` | 保存、更新、查询、列出或忘记记忆 | 保存、更新或忘记 |
| `index_documents` | 逐页解析图书馆 PDF，索引 Note | 建索引含临时下载，扫描页另行确认 |
| `search_index` | 跨文稿检索或列出索引 | 无 |
| `read_index` | 按页及偏移量回读，长页每次最多 6000 字符 | 无 |
| `forget_index` | 移除单份本机索引 | 每次移除 |
| `update_document` | 按版本替换 Note 全文 | 每次写入 |
| `append_document` | 按版本原样追加内容 | 每次写入 |
| `create_chapter` | 在书或章节下新建 Note | 每次新建 |
| `read_selection` | 取当前问题已附带的选区和来源 | 无 |
| `get_workspace` | 查看工作台标签、活动文件和 PDF 页码 | 桌面端可用 |
| `open_document` | 通过图书馆或工作台 ID 打开文稿 | 桌面端逐次确认 |
| `navigate_page` | 当前 PDF 跳页 | 桌面端逐次确认 |
| `export_document` | 导出 Note 或本机索引的文字为 Markdown、PDF | 每次导出，命令行使用下载授权 |
| `undo_action` | 恢复替换或追加前的笔记正文，保留最近 50 条撤销记录 | 每次撤销 |

Agent 默认关闭 `get_documents` 的自动下载，独立脚本沿用原默认值。普通下载保存到 `daily/downloads/`，桌面端以应用所在文件夹为基准。下载原件和建立索引可独立使用。全馆权限针对显式 `all:true`，按 ID 批量读取及递归读取无需单独确认。

## 命令行

开发时在项目根目录使用 Node.js 24。桌面端内置 Node.js，通过标准输入输出管道调用 Agent。

```sh
node agent "查找标题或正文中有线性代数的书，按书柜列出"
node agent --image ./formula.png
node agent --image ./formula.png "解释图中的推导"
node agent --pdf ./教材.pdf
node agent --pdf ./教材.pdf "哪些页介绍了向量空间？"
node agent --pdf ./公式集.pdf --vision-all
node agent "记住我希望每次先给结论"
echo '{"prompt":"解释这个公式","selections":[{"source":"笔记","text":"$x^2$"}]}' | node agent --stdin --json
```

`--image` 接受不超过 10 MiB 的 PNG 或 JPEG。省略问题时仅转写。`--stdin` 读取一个 JSON 对象，除 `prompt` 和 `selections` 外可传 `currentDocument` 字符串、`history` 数组（每项含 `question` 和 `answer`）。`--json` 输出回答、模型轮数和执行记录。

本机 PDF 和向量组件随 `npm run build` 编译。`--pdf` 只接受调用者指定的本机文件。加 `--refresh` 可强制重建，加 `--vision-all` 可要求逐页识图。交互终端逐次询问权限，非交互或 `--stdin` 默认拒绝需要确认的操作。

`--allow-write`、`--allow-download`、`--allow-all` 分别预先授权图书馆写入、普通下载和显式全馆读取。`--allow-memory` 授权修改记忆，`--allow-index` 授权建索引和移除索引（建索引包括临时下载），`--allow-vision` 授权把需要识别的 PDF 页面图片发给豆包。全馆建索引需要同时授权 `--allow-index --allow-all`。授权只对本次调用有效。

## 配置和验证

客户端使用图书馆的 HTTPS 服务。设备目录 `~/Library/Application Support/ZhixuLibrary/` 下的 `server.host` 仅含主机名或 IP，`client.config` 保存设备令牌和证书指纹。配置见[图书馆说明](../daily/README.md#存储与维护)。DeepSeek 对话使用 `POST /api/ai/deepseek`，支持 SSE 流式输出和工具调用。PDF 页面和桌面选区通过 `POST /api/ai/doubao` 识别。客户端无需模型密钥。

[loop.js](loop.js) 每次普通提问或长任务的单个步骤默认最多请求主模型 8 轮、调用工具 12 次。普通任务超时 180 秒，进入索引任务后计时延长至一小时，单次模型请求超时 60 秒。[context.js](context.js) 限制初始消息为 192 KiB，单个工具结果超过 48 KiB 时仅提供预览。上下文超过 288 KiB 时压缩早期结果和历史。[system.md](system.md) 定义模型的回答规则。修改运行时代码后执行 `npm run build` 更新应用包。

- `npm run test:agent` 测试图书馆、长期记忆、索引、逐页识别、授权、取消和执行上限。
- `bash tests/agent_panel.sh` 用本机组件和合成 PDF 检查导入、授权、停止和跨进程回读，远端模型及图书馆使用模拟数据。
- `bash tests/text_gesture.sh` 检查跨窗圈画、取词和框选拖放。

## 服务器密钥文件

服务器的 `/etc/worktablet/.env` 由 root 持有。目录权限为 `0700`，文件权限为 `0600`。仅允许服务读取。配置 `DEEPSEEK_API_KEY` 和 `ARK_API_KEY`，可选 `DEEPSEEK_MODEL`（默认 `deepseek-flash`）及 `DOUBAO_MODEL`（默认 `doubao-seed-2-0-pro-260215`）。服务每次请求时读取该文件，轮换密钥后下次请求即生效。
