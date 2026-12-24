import AppKit
import WebKit

@main @MainActor
struct AgentPanelTest {
    static func main() {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        DispatchQueue.main.asyncAfter(deadline:.now()+40) { print("Agent panel timeout"); exit(1) }
        Task { @MainActor in
            let clipboard = NSPasteboard.withUniqueName()
            let questions = QuestionSession(clipboard:clipboard)
            let area = NSScreen.main!.visibleFrame
            let bottom = CGPoint(x:area.maxX-60,y:area.minY+170)
            var recordingAnchor:CGPoint?
            questions.onRecordingAnchor = { recordingAnchor = $0 }
            let owner = NSWindow(contentRect:CGRect(x:area.midX-200,y:area.midY-100,width:400,height:200),
                                 styleMask:[.titled],backing:.buffered,defer:false)
            NSApp.activate(ignoringOtherApps:true)
            owner.makeKeyAndOrderFront(nil)
            for _ in 0..<100 {
                if owner.isKeyWindow && NSApp.isActive { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            questions.followPet(bottom)
            let panel = questions.agentPanel!
            let field = panel.controls.subviews.compactMap { $0 as? NSTextField }.first { $0.isEditable }!
            precondition(recordingAnchor == bottom && panel.isCompact && panel.isVisible && !panel.isKeyWindow && owner.isKeyWindow)
            precondition(!panel.hidesOnDeactivate && panel.level == .floating && panel.collectionBehavior.contains(.canJoinAllSpaces))
            precondition(field.isEnabled && !field.isHidden && field.frame.width > 140 && panel.frame.height < 70)
            questions.suspend(keepingPet:true)
            precondition(panel.isVisible)
            panel.makeKeyAndOrderFront(nil)
            precondition(panel.makeFirstResponder(field))
            field.stringValue = "保留草稿"
            questions.followPet(CGPoint(x:area.minX+55,y:area.maxY-16))
            precondition(field.stringValue == "保留草稿" && area.contains(panel.frame))
            questions.followPet(nil)
            precondition(!panel.isVisible)
            questions.resumeChat()
            precondition(!panel.isVisible)
            questions.followPet(bottom)
            questions.openAgent(in:owner)
            precondition(panel === questions.agentPanel && !panel.isCompact && field.stringValue == "保留草稿")
            print("PASS persistent prompt, focus, deactivate, drag, hide, restore and draft")
            precondition(recordingAnchor == nil)
            panel.workspace = { name,_ in ["ok":["flush","refresh"].contains(name)] }
            panel.display(marks:[.init(source:"分式示例",text:#"$$\frac{1}{2}$$"#,markdown:nil)],missing:0,timeout:false,error:nil)
            let bubble = panel.contentView as! PetBubble
            precondition(bubble.tail == .bottom && panel.frame.minY == bottom.y+5 && area.contains(panel.frame))
            questions.followPet(CGPoint(x:area.minX+60,y:area.maxY-20))
            precondition(bubble.tail == .left && area.contains(panel.frame))
            questions.followPet(CGPoint(x:area.maxX-60,y:area.maxY-20))
            precondition(bubble.tail == .right && area.contains(panel.frame))
            questions.followPet(nil)
            precondition(bubble.tail == .none && panel.isMovable)
            questions.followPet(bottom)
            let controls = panel.controls.subviews
            let send = controls.compactMap { $0 as? NSButton }.first { $0.accessibilityLabel()=="提问" }!
            let copy = controls.compactMap { $0 as? NSButton }.first { $0.accessibilityLabel() == "复制选区" }!
            @MainActor func checkIcons(_ action:String) {
                panel.controls.layoutSubtreeIfNeeded()
                precondition(copy.accessibilityLabel() == action && !copy.isHidden && copy.frame.width == 22)
                for button in [copy,send] {
                    precondition(button.title.isEmpty && button.image != nil && button.imagePosition == .imageOnly)
                }
            }
            checkIcons("复制选区")
            func body() async -> String {
                (try? await panel.transcript.evaluateJavaScript("document.body.innerText.trim()")) as? String ?? ""
            }
            for _ in 0..<120 {
                if await body().contains("已附上圈选内容") { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            let initial = await body()
            guard initial.contains("已附上圈选内容"), !initial.contains("frac"), !initial.contains("分式示例") else { print(initial); exit(6) }
            panel.transcript.append(role:"question",source:#"求 **结果** \(x_i\)"#)
            panel.transcript.append(role:"answer",source:#"""
            ## 分式
            - **示例** $x_i^2$
            - \(\sqrt{x}\)

            \[
            \frac{1}{2}
            \]

            `$code$`

            ```tex
            $$x$$
            ```

            | 原文 | 结果 |
            |---|---|
            | <script>bad()</script> | $\badcommand$ |

            [示例](https://example.org/) ![图片](https://example.org/image)
            """#)
            let check = """
                const q = document.querySelector('.question');
                const a = document.querySelector('.answer');
                return !!(q.querySelector('strong') && q.querySelector('math msub')
                    && a.querySelector('h2') && a.querySelector('li strong') && a.querySelector('math msqrt')
                    && a.querySelector('math[display=block] mfrac') && a.querySelectorAll('math').length === 3
                    && a.querySelector('pre code').textContent.trim() === '$$x$$'
                    && a.querySelector('table').textContent.includes('badcommand')
                    && !a.querySelector('img, script, a, iframe'));
                """
            let ok = try? await panel.transcript.evaluateJavaScript("(()=>{" + check + "})()")
            guard ok as? Bool == true else {
                print("render failed",try! await panel.transcript.evaluateJavaScript("document.body.innerHTML") as Any)
                exit(12)
            }
            if let path = ProcessInfo.processInfo.environment["ZHIXU_CHAT_PREVIEW"],
               let snapshot = try? await panel.transcript.takeSnapshot(configuration:nil),
               let tiff = snapshot.tiffRepresentation {
                try? NSBitmapImageRep(data:tiff)?.representation(using:.png,properties:[:])?.write(to:URL(fileURLWithPath:path))
            }
            print("PASS pet layout, Markdown, MathML, literal code, malformed TeX and inert content")
            // This harness is a standalone test executable with its own defaults.
            AgentRunner.autoApproveTools = false
            defer { UserDefaults.standard.removeObject(forKey:"WorktabletAutoApproveTools") }
            for allow in [false,true] {
                field.stringValue = "新建测试数学"
                let timer = Timer(timeInterval:0.1,repeats:true) { _ in
                    MainActor.assumeIsolated {
                        if let modal = NSApp.modalWindow, modal !== panel {
                            NSApp.stopModal(withCode:allow ? .alertSecondButtonReturn : .alertFirstButtonReturn)
                        }
                    }
                }
                RunLoop.main.add(timer,forMode:.modalPanel)
                send.performClick(nil)
                for _ in 0..<150 {
                    if send.accessibilityLabel() == "提问" { break }
                    try? await Task.sleep(for:.milliseconds(30))
                }
                timer.invalidate()
                guard await body().hasSuffix(allow ? "已创建测试书" : "已拒绝") else {
                    print("agent response failed",await body(), controls.compactMap { ($0 as? NSTextField)?.stringValue })
                    exit(1)
                }
            }
            AgentRunner.autoApproveTools = true
            let noDialogs = Timer(timeInterval:0.05,repeats:true) { _ in
                MainActor.assumeIsolated {
                    if let modal = NSApp.modalWindow, modal !== panel {
                        print("Unexpected permission dialog in automatic mode")
                        exit(26)
                    }
                }
            }
            RunLoop.main.add(noDialogs,forMode:.modalPanel)
            defer { noDialogs.invalidate() }
            for tool in ["create_book","move_document","library","shelve_books","update_document",
                         "append_document","create_chapter","undo_action","get_documents","download_files",
                         "export_document","index_documents","forget_index","scan_pdf","open_document",
                         "navigate_page","memory"] {
                precondition(AgentRunner.confirm(["name":tool,"args":[String:Any]()]))
            }
            precondition(!AgentRunner.confirm(["name":"unknown","args":[String:Any]()]))
            precondition(!AgentRunner.confirm(["name":"create_book"]))
            let previous = await body()
            field.stringValue = "新建测试数学"
            send.performClick(nil)
            for _ in 0..<150 {
                if send.accessibilityLabel() == "提问" { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            let automatic = await body()
            guard automatic != previous && automatic.hasSuffix("已创建测试书") else { exit(27) }
            print("PASS desktop auto-approval for book creation and all registered permission requests")
            func waitForDOM(_ expression:String) async -> Bool {
                for _ in 0..<120 {
                    if (try? await panel.transcript.evaluateJavaScript(expression)) as? Bool == true { return true }
                    try? await Task.sleep(for:.milliseconds(20))
                }
                return false
            }
            guard !(await body()).contains("工具轮临时文字") else { exit(13) }
            panel.transcript.receive(String(repeating:"长段落\n\n",count:30))
            guard await waitForDOM("document.querySelectorAll('.streaming p').length === 30 && scrollY + innerHeight >= document.body.scrollHeight - 2") else { exit(18) }
            _ = try? await panel.transcript.evaluateJavaScript("scrollTo(0,0)")
            panel.transcript.receive("翻阅时的新内容\n\n")
            guard await waitForDOM("document.querySelector('.streaming')?.innerText.includes('翻阅时的新内容') && scrollY === 0") else { exit(19) }
            _ = try? await panel.transcript.evaluateJavaScript("scrollTo(0,document.body.scrollHeight)")
            panel.transcript.receive("继续跟随")
            guard await waitForDOM("document.querySelector('.streaming')?.innerText.includes('继续跟随') && scrollY + innerHeight >= document.body.scrollHeight - 2") else { exit(20) }
            panel.transcript.receive(nil)
            guard await waitForDOM("!document.querySelector('.streaming') && !document.body.innerText.includes('长段落')") else { exit(21) }
            print("PASS follow output, scroll up to read, resume and discard preview")
            panel.setCompact(true)
            precondition(panel.isCompact && panel.isVisible && recordingAnchor == bottom)
            panel.makeKeyAndOrderFront(nil)
            precondition(panel.makeFirstResponder(field))
            precondition(send.accessibilityLabel() == "提问" && field.placeholderString?.contains("已选 1 段") == true)
            field.stringValue = "测试流式"
            let enter = NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,
                                         windowNumber:panel.windowNumber,context:nil,characters:"\r",charactersIgnoringModifiers:"\r",isARepeat:false,keyCode:36)!
            panel.sendEvent(enter)
            precondition(!panel.isCompact && panel.isVisible && recordingAnchor == nil && send.accessibilityLabel() == "停止")
            precondition(field.isEnabled && field.stringValue.isEmpty)
            field.stringValue = "下一问草稿"
            field.sendAction(field.action,to:field.target)
            precondition(send.accessibilityLabel() == "停止")
            guard await waitForDOM("document.querySelector('.streaming strong')?.textContent === '边写边排' && !document.querySelector('.streaming math')"),
                  field.isEnabled, send.accessibilityLabel() == "停止" else { print("no early Markdown",await body()); exit(14) }
            guard await waitForDOM("document.querySelector('.streaming math[display=block] mfrac')?.textContent === '12'"),
                  field.isEnabled, send.accessibilityLabel() == "停止", !(await body()).contains("生成结束") else { print("no early formula",await body()); exit(15) }
            for _ in 0..<150 {
                if send.accessibilityLabel() == "提问" { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            let completed = await body()
            guard field.isEnabled, field.stringValue == "下一问草稿", completed.hasSuffix("生成结束"), completed.components(separatedBy:"边写边排").count == 2,
                  await waitForDOM("!document.querySelector('.streaming') && !!document.querySelector('article:last-child mfrac')") else { print(completed); exit(16) }
            checkIcons("复制回答")
            if let path = ProcessInfo.processInfo.environment["ZHIXU_COPY_PREVIEW"],
               let image = copy.bitmapImageRepForCachingDisplay(in:copy.bounds) {
                copy.cacheDisplay(in:copy.bounds,to:image)
                try? image.representation(using:.png,properties:[:])?.write(to:URL(fileURLWithPath:path))
            }
            copy.performClick(nil)
            precondition(copy.title.isEmpty && copy.toolTip == "已复制" && copy.imagePosition == .imageOnly)
            precondition(clipboard.string(forType:.string) == "**边写边排**\n\n$$\\frac{1}{2}$$\n\n生成结束")
            try? await Task.sleep(for:.milliseconds(1150))
            checkIcons("复制回答")
            precondition(copy.toolTip == "复制回答")
            print("PASS Markdown and MathML visible before completion, single streamed answer, exact source copy")
            field.stringValue = "测试停止"
            send.performClick(nil)
            guard await waitForDOM("document.querySelector('.streaming')?.innerText.includes('停止前的内容')") else { exit(17) }
            send.performClick(nil)
            let stopped = await body()
            checkIcons("复制片段")
            print("PASS icon-only copy and send controls for selections, answers, feedback and interrupted output")
            guard field.isEnabled && send.accessibilityLabel() == "提问" && stopped.contains("已中断") && stopped.contains("停止前的内容") && !stopped.contains("迟到的内容") else { exit(2) }
            guard controls.contains(where:{ ($0 as? NSButton)?.toolTip=="更多操作" }) else { exit(3) }
            panel.runQuestion("导入测试文件",localPDF:CommandLine.arguments[1])
            for _ in 0..<500 {
                if send.accessibilityLabel() == "提问" { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            guard await body().contains("4 页，已建立本机索引") else { print(await body()); exit(4) }
            field.stringValue = "回读扫描页"
            send.performClick(nil)
            for _ in 0..<150 {
                if send.accessibilityLabel() == "提问" { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            let math = try? await panel.transcript.evaluateJavaScript("document.querySelector('article:last-child math msup')?.textContent")
            guard math as? String == "x2" else { print(await body()); exit(5) }
            checkIcons("复制回答")
            copy.performClick(nil)
            precondition(clipboard.string(forType:.string) == "$$x^2$$")
            clipboard.releaseGlobally()
            print("PASS original LaTeX on private pasteboard")
            guard !controls.contains(where: { $0 is NSPopUpButton }), panel.title == "worktablet" else { exit(7) }
            field.stringValue = "请整理示例"
            send.performClick(nil)
            for _ in 0..<150 {
                if send.accessibilityLabel() == "提问" { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            guard await body().hasSuffix("完成长任务") else { print(await body());exit(8) }
            let inspector = AgentRunner()
            _ = try? await inspector.run(["taskCommand":"list"],confirm:{_ in false})
            guard inspector.tasks.first?["state"] as? String == "done" else { exit(9) }
            field.stringValue = "长任务暂停测试"
            send.performClick(nil)
            for _ in 0..<150 {
                if await body().contains("任务进度") { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            guard await body().contains("任务进度") && send.accessibilityLabel()=="暂停" else { print(await body()); exit(10) }
            send.performClick(nil)
            for _ in 0..<150 {
                if send.accessibilityLabel() == "提问" { break }
                try? await Task.sleep(for:.milliseconds(30))
            }
            let paused = AgentRunner()
            _ = try? await paused.run(["taskCommand":"list"],confirm:{_ in false})
            let final = await body()
            guard field.isEnabled,paused.tasks.first?["state"] as? String == "paused",
                  !final.contains("任务进度") else { print(await body(),paused.tasks); exit(11) }
            print("PASS live plan and pause")
            print("PASS long task and persisted status")
            panel.performClose(nil)
            guard let fresh = questions.agentPanel, fresh !== panel, fresh.isCompact, fresh.isVisible,
                  fresh.selections.isEmpty, recordingAnchor == bottom else { exit(22) }
            print("PASS closing a conversation restores an empty floating prompt")
            print("PASS panel, selected formula, native permission denial and approval, stop, PDF import and follow-up")
            exit(0)
        }
        NSApp.run()
    }
}
