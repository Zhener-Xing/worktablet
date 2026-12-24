import AppKit

/// One process per task. Only native UI can start it and approve side effects.
@MainActor
final class AgentRunner {
    typealias Workspace = @MainActor (String,[String:Any]) async -> [String:Any]
    var workspace: Workspace?
    var onTask: (([String:Any]) -> Void)?
    private(set) var tasks = [[String:Any]]()
    private(set) var taskInfo: [String:Any]?
    var onProgress: ((String) -> Void)?
    var onDelta: ((String?) -> Void)?
    private(set) var importedSource: String?
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()

    func stop() {
        if process.isRunning { process.terminate() }
    }

    func run(_ request:[String:Any], confirm:([String:Any]) -> Bool) async throws -> String {
        let fm = FileManager.default
        var runtimes = [Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/node").path]
        #if ZHIXU_QA
        runtimes += ["/usr/local/bin/node","/opt/homebrew/bin/node"]
        #endif
        guard let node = runtimes.first(where:fm.isExecutableFile(atPath:)),
              let script = Bundle.main.resourceURL?.appendingPathComponent("agent/index.js"),
              fm.fileExists(atPath:script.path) else { throw SelectionError("找不到worktablet Agent 或 Node.js") }
        let data = try JSONSerialization.data(withJSONObject:request)
        guard data.count <= 256 * 1024 else { throw SelectionError("上下文太长，请缩小选区或开启新问题") }
        process.executableURL = URL(fileURLWithPath:node)
        process.arguments = [script.path,"--bridge"]
        let root = fm.homeDirectoryForCurrentUser.appendingPathComponent("Downloads/worktablet")
        process.environment = ["HOME":fm.homeDirectoryForCurrentUser.path,
                               "ZHIXU_DOWNLOAD_DIR":root.path]
        #if ZHIXU_QA
        process.environment?["ZHIXU_AGENT_DIR"] = script.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("test-data").path
        #endif
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
        let writer = input.fileHandleForWriting
        defer { try? writer.close() }
        try await Task.detached { try writer.write(contentsOf:data + Data([10])) }.value
        for try await line in output.fileHandleForReading.bytes.lines {
            try Task.checkCancellation()
            guard let message = try JSONSerialization.jsonObject(with:Data(line.utf8)) as? [String:Any] else { break }
            switch message["type"] as? String {
            case "delta":
                guard let text = message["text"] as? String else { throw SelectionError("回答片段无效") }
                onDelta?(text)
            case "reset":
                onDelta?(nil)
            case "task":
                if let summary = message["task"] as? [String:Any] {
                    taskInfo = summary
                    onTask?(summary)
                }
            case "workspace":
                guard let name = message["name"] as? String,
                      ["get_workspace","navigate_page","open_document","refresh","flush"].contains(name),
                      let args = message["args"] as? [String:Any] else { throw SelectionError("工作台请求无效") }
                let result = await workspace?(name,args) ?? ["error":"工作台未连接"]
                try Task.checkCancellation()
                try writer.write(contentsOf:JSONSerialization.data(withJSONObject:result)+Data([10]))
            case "progress":
                if let text = message["text"] as? String { onProgress?(text) }
            case "confirm":
                let reply = confirm(message) ? "allow\n" : "deny\n"
                try Task.checkCancellation()
                try writer.write(contentsOf:Data(reply.utf8))
            case "done":
                tasks = message["tasks"] as? [[String:Any]] ?? []
                taskInfo = message["task"] as? [String:Any]
                if let source = message["source"] as? [String:Any],let id = source["id"] as? String,
                   let name = source["name"] as? String, let pages = source["pages"] as? Int {
                    importedSource = "\(name) · 索引 ID \(id) · \(pages) 页"
                }
                if let answer = message["answer"] as? String { return answer }
                throw SelectionError("Agent 未返回回答")
            case "error":
                let trace = message["trace"] as? [[String:Any]] ?? []
                let warning = trace.contains { $0["ids"] != nil || $0["createdId"] != nil || $0["status"] as? String == "started" }
                throw SelectionError((message["error"] as? String ?? "Agent 执行失败") +
                                      (warning ? "，请先在图书馆核对操作结果。" : ""))
            default: throw SelectionError("Agent 返回格式无效")
            }
        }
        throw SelectionError("Agent 已停止")
    }

    // Only native preferences control approval, never model or document content.
    static var autoApproveTools:Bool {
        get { UserDefaults.standard.bool(forKey:"WorktabletAutoApproveTools") }
        set { UserDefaults.standard.set(newValue,forKey:"WorktabletAutoApproveTools") }
    }

    static func confirm(_ message:[String:Any]) -> Bool {
        let names = ["update_document":"替换笔记全文","append_document":"追加笔记内容","create_chapter":"新建章节",
                     "undo_action":"恢复笔记原文","open_document":"打开文稿","navigate_page":"跳转 PDF 页码",
                     "export_document":"导出文档","memory":"更改长期记忆","index_documents":"在本机解析并建立索引","forget_index":"移除本机索引",
                     "scan_pdf":"发送下列页面给云端识别","create_book":"新建书本","move_document":"移动文档","library":"修改书柜或归类",
                     "shelve_books":"更改上架状态","download_files":"下载原件","get_documents":"批量读取或下载文稿"]
        guard let name = message["name"] as? String, let title = names[name],
              let args = message["args"] as? [String:Any] else { return false }
        if autoApproveTools { return true }
        guard let data = try? JSONSerialization.data(withJSONObject:args,options:[.prettyPrinted,.sortedKeys]) else { return false }
        let dialog = NSAlert()
        dialog.messageText = "允许 worktablet \(title)？"
        let notes = ["memory":"保存的记忆可在以后提问时提供给云端助手。删除只影响长期记忆。",
                     "index_documents":"PDF 会临时下载并逐页解析。原文和向量保存在本机，命中片段可随提问发给云端助手。扫描页另行确认。",
                     "forget_index":"只会移除本机索引，图书馆和本机原件不变。",
                     "scan_pdf":"将逐页发送整页图片给云端，按实际用量计费。取消后保留可提取的文字。"]
        dialog.informativeText = notes[name] ?? "请核对本次调用的目标和内容。选中「允许一次」只会执行下面这次操作。"
        let preview = NSTextView.scrollableTextView()
        preview.frame = NSRect(x:0,y:0,width:390,height:160)
        if let text = preview.documentView as? NSTextView {
            text.string = String(decoding:data,as:UTF8.self)
            text.isEditable = false
            text.font = .monospacedSystemFont(ofSize:12,weight:.regular)
        }
        dialog.accessoryView = preview
        dialog.addButton(withTitle:"取消")
        dialog.addButton(withTitle:"允许一次")
        return dialog.runModal() == .alertSecondButtonReturn
    }
}
