import AppKit
import WebKit
import UniformTypeIdentifiers

final class FilePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class WorkbenchApp: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply, WKDownloadDelegate {
    var mainWindow: NSWindow!
    var mainWebView: WKWebView!
    let daily = DailyBridge()
    let stickies = DesktopStickies()
    let shelfWorld = WKContentWorld.world(name:"local.zhixu.shelf")
    private lazy var workspaceHTML = Bundle.main.url(forResource:"workspace",withExtension:"html").flatMap { try? Data(contentsOf:$0) }
    private var bundledLoads = Set<ObjectIdentifier>()
    let pageNavigation = PageNavigation()
    var photos: PhotoShelf!
    var recordings: RecordingBar!
    weak var gestureSource: WKWebView?
    let questions = QuestionSession()
    let pet = DesktopPet()
    var panels: [ObjectIdentifier: FilePanel] = [:]
    var views: [ObjectIdentifier: WKWebView] = [:]
    var titleObservers: [ObjectIdentifier: NSKeyValueObservation] = [:]
    var closing = Set<ObjectIdentifier>()
    var modalDepth = 0
    var windowGestures: [ObjectIdentifier: (frame: NSRect, mouse: NSPoint)] = [:]
    var terminating = false
    var quitPending = false
    var downloadTargets: [ObjectIdentifier: (temporary: URL, destination: URL)] = [:]
    let workspaceURL = URL(string: Bundle.main.object(forInfoDictionaryKey: "WorkspaceURL") as? String ?? "http://127.0.0.1:2333/")!

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
        NSApp.setActivationPolicy(.regular)
        buildMenu()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        configure(config)
        // Only the signed main view gets the library bridge, in its own JS
        // world. Floating file windows and editor scripts cannot call it.
        let controller = config.userContentController
        daily.origin = workspaceURL
        controller.addScriptMessageHandler(daily,contentWorld:shelfWorld,name:"library")
        controller.addScriptMessageHandler(self,contentWorld:shelfWorld,name:"workspaceCapsule")
        controller.add(self,contentWorld:shelfWorld,name:"dailyNavigation")
        controller.add(self,contentWorld:shelfWorld,name:"desktopStickies")
        if let url = Bundle.main.url(forResource:"shelf",withExtension:"js"),
           let source = try? String(contentsOf:url,encoding:.utf8) {
            controller.addUserScript(WKUserScript(source:source,injectionTime:.atDocumentEnd,forMainFrameOnly:true,in:shelfWorld))
        }
        mainWebView = makeWebView(config)
        questions.workspace = { [weak self] method,args in
            guard let self else { return ["error":"工作台已关闭"] }
            return await withCheckedContinuation { continuation in
                self.mainWebView.callAsyncJavaScript(
                    "return await window.agentWorkspace(method,args)",
                    arguments:["method":method,"args":args],in:nil,in:self.shelfWorld) { result in
                    continuation.resume(returning:((try? result.get()) as? [String:Any]) ?? ["error":"工作台暂时不可用"])
                }
            }
        }
        daily.owner = mainWebView
        mainWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 820), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        mainWindow.title = "worktablet · 书架"
        mainWindow.minSize = NSSize(width: 700, height: 480)
        let content = NSView(frame: mainWindow.contentView!.bounds)
        mainWebView.frame = content.bounds
        mainWebView.autoresizingMask = [.width,.height]
        content.addSubview(mainWebView)
        pageNavigation.onSelect = { [weak self] page in self?.displayPage(page) }
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .right
        accessory.view = pageNavigation
        mainWindow.addTitlebarAccessoryViewController(accessory)
        #if ZHIXU_QA
        let photoRoot = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ZHIXU_QA_INBOX"] ?? NSTemporaryDirectory() + "zhixu-qa")
        #else
        let photoRoot = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/worktablet/received",isDirectory:true)
        try? FileManager.default.createDirectory(at:photoRoot,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        #endif
        photos = PhotoShelf(root: photoRoot, size: content.bounds.size)
        photos.onOpen = { [weak self] panel in self?.questions.register(panel) }
        content.addSubview(photos)
        mainWindow.contentView = content
        stickies.connect(owner:mainWindow,web:mainWebView,world:shelfWorld)
        recordings = RecordingBar(root:photoRoot, owner:mainWindow)
        questions.acceptsDrop = { [weak self] view in self?.isWorkspace(view.url) == true }
        questions.onClearLookup = { [weak self] in self?.recordings.clearGesture() }
        questions.onPhotoLookup = { [weak self] text,notice in self?.recordings.showGesture(text,notice:notice) }
        recordings.onGestureDismiss = { [weak self] in
            self?.gestureSource?.evaluateJavaScript("window.zhixuTextGesture?.dismiss()", completionHandler:nil)
            self?.gestureSource = nil
        }
        pet.onAsk = { [weak self] in self?.askAgent(nil) }
        pet.onHeadPosition = { [weak self] head in self?.questions.followPet(head) }
        questions.onRecordingAnchor = { [weak self] head in
            guard let self else { return }
            self.recordings.followPet(head,above:head == nil ? nil : self.questions.agentPanel?.frame)
        }
        mainWindow.delegate = self
        mainWindow.isReleasedWhenClosed = false
        mainWindow.setFrameAutosaveName("ZhixuMainWindow")
        mainWindow.center()
        mainWindow.makeKeyAndOrderFront(nil)
        loadWorkspace(mainWebView,workspaceURL)
        mainWindow.makeFirstResponder(mainWebView)
        NSApp.activate(ignoringOtherApps: true)
        showPanels()
    }

    func displayPage(_ segment:Int, pickBooks:Bool = false) {
        let library = segment == 1
        pageNavigation.selection = library ? 1 : 0
        if library {
            mainWebView.evaluateJavaScript("window.zhixuPrepareDesktopClose?.()")
            questions.suspend(keepingPet:true)
            panels.values.forEach { $0.orderOut(nil) }
        } else { showPanels() }
        mainWebView.callAsyncJavaScript("window.setDailyPage?.(page, pick)", arguments:[
            "page":library ? "library" : "shelf", "pick":pickBooks
        ], in:nil, in:shelfWorld, completionHandler:nil)
        stickies.layout()
        mainWindow.makeFirstResponder(mainWebView)
        mainWindow.title = "worktablet · " + pageNavigation.currentTitle
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        bundledLoads.remove(ObjectIdentifier(webView))
        if webView === mainWebView && pageNavigation.selection == 1 { displayPage(1) }
    }

    // Keep the original WebKit storage origin, but run the signed bundle's
    // editor in both the main view and floating windows, including on reload.
    func loadWorkspace(_ view:WKWebView, _ url:URL) {
        guard let data = workspaceHTML else { alert("无法打开书架","缺少本机编辑器资源。"); return }
        bundledLoads.insert(ObjectIdentifier(view))
        view.load(data,mimeType:"text/html",characterEncodingName:"utf-8",baseURL:url)
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.name == "workspaceCapsule", message.frameInfo.isMainFrame, message.webView === mainWebView,
              message.frameInfo.request.url == workspaceURL,
              let request = message.body as? [String:Any], let action = request["action"] as? String
        else { replyHandler(nil,"来源无效"); return }
        mainWebView.callAsyncJavaScript("return await window.workspaceCapsule(request)",arguments:["request":request],in:nil,in:.page) { result in
            switch result {
            case .success(let value):
                if (action == "clear" || action == "undoClear"), let token = request["token"] as? String {
                    var counts: [String:Any] = ["files":value as? Int ?? 0, "photos":0]
                    do { counts["photos"] = try self.photos.clearPhotos(token:token, undo:action == "undoClear") }
                    catch { counts["error"] = action == "clear" ? "照片未能清空" : "照片未能恢复" }
                    replyHandler(counts,nil)
                    return
                }
                if action == "open", value as? Bool == true, self.pageNavigation.selection == 1 { self.displayPage(0) }
                replyHandler(value,nil)
            case .failure(let error):
                replyHandler(nil,(error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? "文件操作失败，请重试")
            }
        }
    }
    @objc func showShelf(_ sender: Any?) { displayPage(0); showMain(nil) }
    @objc func showLibrary(_ sender: Any?) { displayPage(1); showMain(nil) }

    func configure(_ configuration: WKWebViewConfiguration) {
        // Each window has its own handler, all restricted to the workbench origin.
        configuration.userContentController = WKUserContentController()
        configuration.userContentController.add(self, name: "zhixuWindow")
        let script = "Object.defineProperty(window,'zhixuDesktop',{value:true,writable:false});"
        configuration.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if let directory = Bundle.main.resourceURL, let drop = try? NoteDrop.script(in:directory) {
            configuration.userContentController.addUserScript(WKUserScript(source:drop,injectionTime:.atDocumentEnd,forMainFrameOnly:true))
        }
        if let url = Bundle.main.url(forResource:"TextGesture", withExtension:"js"),
           let gestures = try? String(contentsOf:url, encoding:.utf8) {
            configuration.userContentController.addUserScript(WKUserScript(source:gestures, injectionTime:.atDocumentEnd, forMainFrameOnly:true))
        }
        if mainWebView == nil {
            // The tab observer sends identity and layout only. Media stays in native panels.
            let world = WKContentWorld.world(name: "local.zhixu.tab-observer")
            configuration.userContentController.add(self, contentWorld:world, name:"activeNote")
            let observer = """
            (() => {
              const tabs = document.getElementById('workspace-tabs');
              const nav = tabs?.closest('nav') || tabs;
              const tools = document.querySelector('.editor-toolbar-region');
              const files = document.getElementById('file-view');
              let previous, observedHead;
              const update = () => {
                const active = tabs?.querySelector('[aria-selected="true"]');
                const rect = active?.getBoundingClientRect();
                const x = rect && innerWidth ? (rect.left + rect.width/2)/innerWidth : 0.5;
                const head = files?.querySelector('.file-page:not([hidden]) > .file-view-head');
                if (head !== observedHead) {
                  if (observedHead) sizes.unobserve(observedHead);
                  if (head) sizes.observe(head);
                  observedHead = head;
                }
                const button = head?.querySelector('[data-download-original]')?.getBoundingClientRect();
                // Keep the panel pinned when the document scrolls under it.
                const right = button?.width ? innerWidth - button.left + 8 : 0;
                const top = right ? button.bottom + scrollY + 8 :
                  Math.max(nav?.getBoundingClientRect().bottom || 118, tools?.getBoundingClientRect().bottom || 0) + 52;
                const info = {id:tabs?.dataset.activeId || active?.dataset.viewId || '', x, top, right};
                if (previous && previous.id === info.id && previous.x === x && previous.top === top && previous.right === right) return;
                previous = info;
                window.webkit.messageHandlers.activeNote.postMessage(info);
              };
              if (tabs) new MutationObserver(update).observe(tabs,{subtree:true,childList:true,attributes:true,attributeFilter:['aria-selected','data-active-id']});
              const sizes = new ResizeObserver(update);
              if (files) new MutationObserver(update).observe(files,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden']});
              for (const item of [nav,tools]) if (item) sizes.observe(item);
              tabs?.addEventListener('scroll',update,{passive:true});
              window.addEventListener('resize',update);
              update();
            })();
            """
            configuration.userContentController.addUserScript(WKUserScript(source:observer,injectionTime:.atDocumentEnd,forMainFrameOnly:true,in:world))
        }
    }
    func makeWebView(_ configuration: WKWebViewConfiguration) -> WKWebView {
        let view = WorkbenchWebView(frame: .zero, configuration: configuration)
        view.uiDelegate = self
        view.navigationDelegate = self
        view.allowsMagnification = false // Zoom only the document, keeping window controls fixed.
        return view
    }
    func isWorkspace(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == workspaceURL.scheme && url.host == workspaceURL.host && url.port == workspaceURL.port && url.path == workspaceURL.path
    }
    func isFileWindow(_ url: URL?) -> Bool {
        guard isWorkspace(url), let url, let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        return components.queryItems?.contains(where: { $0.name == "floating" && !($0.value ?? "").isEmpty }) == true
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard webView === mainWebView, isFileWindow(navigationAction.request.url) else {
            if let url = navigationAction.request.url, ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
            return nil
        }
        configure(configuration)
        let child = makeWebView(configuration)
        let screen = mainWindow.screen?.visibleFrame ?? NSScreen.main!.visibleFrame
        let width = min(CGFloat(windowFeatures.width?.doubleValue ?? 680), screen.width - 40)
        let height = min(CGFloat(windowFeatures.height?.doubleValue ?? 680), screen.height - 60)
        let offset = CGFloat(panels.count % 5) * 24
        let frame = NSRect(x: max(screen.minX + 12, min(mainWindow.frame.maxX - width - 22 + offset, screen.maxX - width - 12)), y: max(screen.minY + 12, min(mainWindow.frame.maxY - height - 50 - offset, screen.maxY - height - 20)), width: width, height: height)
        let panel = FilePanel(contentRect: frame, styleMask: [.titled, .closable, .resizable, .utilityWindow], backing: .buffered, defer: false)
        panel.title = "文件"
        panel.minSize = NSSize(width: 380, height: 300)
        panel.isReleasedWhenClosed = false
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = true
        panel.level = .normal
        panel.collectionBehavior = [.fullScreenAuxiliary]
        panel.becomesKeyOnlyIfNeeded = false
        panel.contentView = child
        panel.delegate = self
        let key = ObjectIdentifier(child)
        panels[key] = panel; views[key] = child
        titleObservers[key] = child.observe(\.title, options: [.new]) { [weak panel] view, _ in
            MainActor.assumeIsolated { panel?.title = view.title ?? "文件" }
        }
        mainWindow.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        return child
    }
    func webViewDidClose(_ webView: WKWebView) { disposePanel(webView) }
    func disposePanel(_ view: WKWebView) {
        let key = ObjectIdentifier(view)
        guard let panel = panels[key] else { return }
        if gestureSource === view { recordings.clearGesture() }
        closing.insert(ObjectIdentifier(panel))
        mainWindow.removeChildWindow(panel)
        panel.close()
        titleObservers.removeValue(forKey: key)
        panels.removeValue(forKey: key); views.removeValue(forKey: key)
        closing.remove(ObjectIdentifier(panel))
        windowGestures.removeValue(forKey: key)
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if terminating || closing.contains(ObjectIdentifier(sender)) { return true }
        if sender === mainWindow { NSApp.terminate(nil); return false }
        if let pair = panels.first(where: { $0.value === sender }), let view = views[pair.key] {
            view.evaluateJavaScript("if(window.zhixuFlushDetached){document.getElementById('close-detached-file')?.click()}else{window.close()}") { [weak self, weak view] _, error in
                if error != nil, let view { self?.disposePanel(view) }
            }
            return false
        }
        return true
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if terminating { return .terminateNow }
        if quitPending { return .terminateCancel }
        quitPending = true
        mainWebView.callAsyncJavaScript("return await window.flushLibrary?.()", arguments:[:], in:nil, in:shelfWorld) { [weak self] result in
            guard let self else { sender.reply(toApplicationShouldTerminate:true); return }
            if case .success(let saved) = result, (saved as? Bool) == false {
                self.quitPending = false
                self.showShelf(nil)
                self.alert("图书馆尚未保存", "请等待传输完成，或重试保存后退出。")
                sender.reply(toApplicationShouldTerminate:false)
                return
            }
            self.finishQuit(sender)
        }
        return .terminateLater
    }
    func finishQuit(_ sender:NSApplication) {
        mainWebView.evaluateJavaScript("typeof window.zhixuPrepareDesktopClose==='function'?window.zhixuPrepareDesktopClose():true") { [weak self] result, error in
            guard let self else { sender.reply(toApplicationShouldTerminate: true); return }
            self.quitPending = false
            if error == nil && (result as? Bool) == false {
                self.alert("还有未保存的修改", "请先在工作台保存文稿，再退出。")
                sender.reply(toApplicationShouldTerminate: false)
            } else {
                self.terminating = true
                for view in Array(self.views.values) { self.disposePanel(view) }
                sender.reply(toApplicationShouldTerminate: true)
            }
        }
    }
    func applicationWillTerminate(_ notification: Notification) { pet.stop() }
    func hidePanels(keepingPet:Bool = false) {
        questions.suspend(keepingPet:keepingPet)
        if !keepingPet { pet.suspend() }
        photos?.hidePanels()
        recordings?.suspend()
        panels.values.forEach { $0.orderOut(nil) }
    }
    func applicationDidChangeScreenParameters(_ notification: Notification) { questions.resetDisplays(); stickies.layout() }
    func applicationDidResignActive(_ notification: Notification) { hidePanels(keepingPet:true); stickies.layout() }
    func applicationDidBecomeActive(_ notification: Notification) { showPanels() }
    func windowDidMiniaturize(_ notification: Notification) { if notification.object as? NSWindow === mainWindow { hidePanels(keepingPet:true); stickies.layout() } }
    func windowDidDeminiaturize(_ notification: Notification) { if notification.object as? NSWindow === mainWindow { showPanels() } }
    func windowDidResize(_ notification: Notification) {
        if notification.object as? NSWindow === mainWindow { recordings?.positionPanel(); stickies.layout() }
    }
    func windowDidMove(_ notification: Notification) {
        if notification.object as? NSWindow === mainWindow { recordings?.positionPanel(); stickies.layout() }
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { showMain(nil); return true }
    func showPanels() {
        guard mainWindow != nil, modalDepth == 0, !NSApp.isHidden else { return }
        if !UserDefaults.standard.bool(forKey:"hideDesktopPet") {
            pet.show(in:mainWindow)
            questions.resumeChat()
        }
        guard NSApp.isActive, mainWindow.isVisible, !mainWindow.isMiniaturized else { return }
        stickies.layout()
        photos?.showPanels()
        if pageNavigation.selection == 0 {
            for panel in panels.values {
                if panel.parent == nil { mainWindow.addChildWindow(panel, ordered: .above) }
                panel.orderFront(nil)
            }
        }
        recordings?.resume()
        if pageNavigation.selection == 0 { questions.resume() }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "desktopStickies", message.frameInfo.isMainFrame, message.webView === mainWebView,
           message.frameInfo.request.url == workspaceURL,
           let payload = message.body as? [String:Any] {
            stickies.receive(payload)
            return
        }
        if message.name == "dailyNavigation", message.frameInfo.isMainFrame, message.webView === mainWebView,
           message.frameInfo.request.url == workspaceURL {
            if let payload = message.body as? [String:Any], let controls = payload["controlsOpen"] as? Bool {
                questions.ink.controlsWindow = controls ? mainWindow : nil
            } else if let page = message.body as? String, ["library","shelf","pick"].contains(page) {
                displayPage(page == "shelf" ? 0 : 1, pickBooks:page == "pick")
            }
            return
        }
        if message.name == "activeNote", message.frameInfo.isMainFrame, isWorkspace(message.frameInfo.request.url),
           message.webView === mainWebView, let info = message.body as? [String:Any],
           let id = info["id"] as? String, id.utf8.count <= 512,
           let x = info["x"] as? Double, let top = info["top"] as? Double,
           let right = info["right"] as? Double, x.isFinite, top.isFinite, right.isFinite {
            photos.select(id)
            recordings.select(id, center:x, contentTop:top, rightInset:right)
            return
        }
        guard message.frameInfo.isMainFrame, isWorkspace(message.frameInfo.request.url), let view = message.webView, let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
        if action == "libraryEdit", view === mainWebView, let id = body["id"] as? String {
            mainWebView.callAsyncJavaScript("window.linkedEdit?.(id)",arguments:["id":id],in:nil,in:shelfWorld,completionHandler:nil)
            return
        }
        if action.hasPrefix("qa"), view === mainWebView || views[ObjectIdentifier(view)] === view {
            questions.receive(action,body,from:view)
            return
        }
        if action == "textGesture", view === mainWebView || views[ObjectIdentifier(view)] === view,
           let text = body["text"] as? String, text.utf16.count <= 8192, let notice = body["notice"] as? Bool {
            if text.isEmpty {
                if gestureSource === view { gestureSource = nil; recordings.clearGesture() }
            } else {
                questions.cancelLookup()
                if gestureSource !== view { recordings.clearGesture() }
                gestureSource = view
                recordings.showGesture(text, notice:notice)
            }
            return
        }
        if action == "focusFile", view === mainWebView, let id = body["id"] as? String {
            for (key, child) in views { if URLComponents(url: child.url ?? workspaceURL, resolvingAgainstBaseURL: false)?.queryItems?.contains(where: { $0.name == "floating" && $0.value == id }) == true { panels[key]?.makeKeyAndOrderFront(nil); return } }
            return
        }
        guard isFileWindow(message.frameInfo.request.url), let panel = panels[ObjectIdentifier(view)] else { return }
        let key = ObjectIdentifier(view)
        if action == "beginMove" || action == "beginResize" { windowGestures[key] = (panel.frame, NSEvent.mouseLocation); return }
        guard let gesture = windowGestures[key] else { return }
        let point = NSEvent.mouseLocation, screen = panel.screen?.visibleFrame ?? NSScreen.main!.visibleFrame
        if action == "move" {
            let x = gesture.frame.minX + point.x - gesture.mouse.x, y = gesture.frame.minY + point.y - gesture.mouse.y
            panel.setFrameOrigin(NSPoint(x: max(screen.minX - panel.frame.width + 80, min(x, screen.maxX - 80)), y: max(screen.minY, min(y, screen.maxY - 40))))
        } else if action == "resize" {
            var frame = gesture.frame
            frame.size.width = max(380, min(gesture.frame.width + point.x - gesture.mouse.x, screen.width))
            frame.size.height = max(300, min(gesture.frame.height - point.y + gesture.mouse.y, screen.height))
            frame.origin.y = gesture.frame.maxY - frame.height
            panel.setFrame(frame, display: true)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if navigationAction.shouldPerformDownload { decisionHandler(.download); return }
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if isWorkspace(url) {
            if navigationAction.targetFrame == nil || bundledLoads.remove(ObjectIdentifier(webView)) != nil {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
                if navigationAction.targetFrame?.isMainFrame == true { loadWorkspace(webView,url) }
            }
            return
        }
        if url.scheme == "blob" || url.absoluteString == "about:blank" { decisionHandler(.allow); return }
        if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) { decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download) }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel(); panel.canChooseDirectories = parameters.allowsDirectories; panel.canChooseFiles = true; panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        let owner = webView.window ?? mainWindow!
        if owner === mainWindow { beginRootSheet() }
        panel.beginSheetModal(for: owner) { [weak self] response in
            if owner === self?.mainWindow { self?.endRootSheet() }
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel(); panel.nameFieldStringValue = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        beginRootSheet()
        panel.beginSheetModal(for: mainWindow) { [weak self] response in
            self?.endRootSheet()
            guard response == .OK, let destination = panel.url else { completionHandler(nil); return }
            let temporary = destination.deletingLastPathComponent().appendingPathComponent(".zhixu-download-" + UUID().uuidString)
            self?.downloadTargets[ObjectIdentifier(download)] = (temporary, destination)
            completionHandler(temporary)
        }
    }
    func downloadDidFinish(_ download: WKDownload) {
        guard let target = downloadTargets.removeValue(forKey: ObjectIdentifier(download)) else { return }
        do {
            if FileManager.default.fileExists(atPath: target.destination.path) { _ = try FileManager.default.replaceItemAt(target.destination, withItemAt: target.temporary) }
            else { try FileManager.default.moveItem(at: target.temporary, to: target.destination) }
        } catch { alert("无法保存下载文件", "下载保留在所选目录中：" + target.temporary.lastPathComponent) }
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let target = downloadTargets.removeValue(forKey: ObjectIdentifier(download)) { try? FileManager.default.removeItem(at: target.temporary) }
        if (error as NSError).code != NSURLErrorCancelled { alert("下载未完成", "请重试。") }
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) { alert("worktablet", message); completionHandler() }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) { let dialog = NSAlert(); dialog.messageText = message; dialog.addButton(withTitle: "确定"); dialog.addButton(withTitle: "取消"); completionHandler(dialog.runModal() == .alertFirstButtonReturn) }
    func webView(_ webView: WKWebView, runBeforeUnloadConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) { let dialog = NSAlert(); dialog.messageText = "有修改尚未保存"; dialog.informativeText = "是否仍要离开？"; dialog.addButton(withTitle: "保留页面"); dialog.addButton(withTitle: "离开"); completionHandler(dialog.runModal() == .alertSecondButtonReturn) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === mainWebView { alert("书架加载失败",error.localizedDescription) }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { if webView === mainWebView, (error as NSError).code != NSURLErrorCancelled { alert("暂时无法连接工作台", "请检查网络后，在「显示」菜单选择「重新载入」。本地笔记仍保留在客户端中。") } }
    func beginRootSheet() { modalDepth += 1; stickies.suspend(true); hidePanels() }
    func endRootSheet() { modalDepth = max(0, modalDepth - 1); stickies.suspend(modalDepth > 0); showPanels() }
    func alert(_ title: String, _ text: String) { beginRootSheet(); defer { endRootSheet() }; let dialog = NSAlert(); dialog.messageText = title; dialog.informativeText = text; dialog.addButton(withTitle: "好"); dialog.runModal() }

    func buildMenu() {
        let bar = NSMenu()
        func addMenu(_ title: String) -> NSMenu { let item = NSMenuItem(); bar.addItem(item); let menu = NSMenu(title: title); item.submenu = menu; return menu }
        func item(_ menu: NSMenu, _ title: String, _ selector: Selector, _ key: String = "") { let entry = NSMenuItem(title: title, action: selector, keyEquivalent: key); entry.target = self; menu.addItem(entry) }
        let app = addMenu("worktablet")
        item(app, "关于 worktablet", #selector(about))
        app.addItem(.separator()); app.addItem(withTitle: "隐藏 worktablet", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(.separator()); app.addItem(withTitle: "退出 worktablet", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = addMenu("文件"); item(file, "导出工作台备份…", #selector(exportBackup)); item(file, "导入工作台备份…", #selector(importBackup)); file.addItem(.separator()); item(file, "打开网页版本", #selector(openBrowser)); item(file, "关闭当前窗口", #selector(closeCurrent), "w")
        let edit = addMenu("编辑")
        for (title, action, key) in [("撤销", "undo:", "z"), ("重做", "redo:", "Z"), ("剪切", "cut:", "x"), ("复制", "copy:", "c"), ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] { edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key) }
        edit.addItem(.separator())
        item(edit, "圈画取词一次（⌥ 拖动，图片交给云端识别）", #selector(armTextGesture))
        let view = addMenu("显示"); item(view, "书架", #selector(showShelf), "1"); item(view, "图书馆", #selector(showLibrary), "3"); item(view, "重新载入", #selector(reload), "r"); view.addItem(.separator()); item(view, "放大文件", #selector(zoomIn), "+"); item(view, "缩小文件", #selector(zoomOut), "-"); item(view, "适应窗口宽度", #selector(zoomFit), "0")
        view.addItem(.separator())
        item(view, "打开对话…", #selector(askAgent), "J")
        item(view, "显示桌宠", #selector(togglePet))
        view.items.last?.state = UserDefaults.standard.bool(forKey: "hideDesktopPet") ? .off : .on
        let windows = addMenu("窗口"); windows.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"); NSApp.windowsMenu = windows
        #if ZHIXU_QA
        item(view, "验证窗口联动", #selector(verifyWindowLifecycle))
        #endif
        NSApp.mainMenu = bar
    }
    #if ZHIXU_QA
    @objc func verifyWindowLifecycle(_ sender: Any?) {
        let count = panels.count
        var ordered: [NSWindow] = []
        NSApp.enumerateWindows(options: .orderedFrontToBack) { window, _ in ordered.append(window) }
        let rootIndex = ordered.firstIndex { $0 === mainWindow } ?? -1
        let attached = count >= 2 && rootIndex >= 0 && panels.values.allSatisfy { panel in panel.parent === mainWindow && (ordered.firstIndex { $0 === panel } ?? Int.max) < rootIndex }
        let details = panels.values.map { "parent=\($0.parent === mainWindow), childIndex=\(ordered.firstIndex(of: $0) ?? -1), mainIndex=\(rootIndex), childLevel=\($0.level.rawValue), mainLevel=\(mainWindow.level.rawValue)" }.joined(separator: "\n")
        mainWindow.miniaturize(nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in
            let minimized = panels.values.allSatisfy { !$0.isVisible }
            mainWindow.deminiaturize(nil); mainWindow.makeKeyAndOrderFront(nil); showPanels()
            NSApp.hide(nil)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in
                let hidden = panels.values.allSatisfy { !$0.isVisible }
                NSApp.unhide(nil); NSApp.activate(ignoringOtherApps: true); mainWindow.makeKeyAndOrderFront(nil); showPanels()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in
                    let restored = panels.count == count && panels.values.allSatisfy { $0.isVisible && $0.parent === mainWindow }
                    alert("窗口联动验收", "窗口数量：\(count)\n附属并在主窗口上方：\(attached)\n最小化时全部隐藏：\(minimized)\n切走时全部隐藏：\(hidden)\n返回后全部恢复：\(restored)\n\(details)")
                }
            }
        }
    }
    #endif
    @objc func askAgent(_ sender:Any?) {
        questions.openAgent(in:mainWindow)
    }
    @objc func armTextGesture(_ sender: Any?) {
        if let photo = NSApp.keyWindow as? PhotoPanel {
            if !photo.card.questioning && !photo.card.boxing { photo.card.armed = true }
            return
        }
        let view = NSApp.keyWindow?.contentView as? WKWebView ?? mainWebView!
        questions.armLookup(in:view)
        view.evaluateJavaScript("window.zhixuTextGesture?.arm()", completionHandler:nil)
    }
    @objc func togglePet(_ sender: NSMenuItem) {
        let hide = sender.state == .on
        UserDefaults.standard.set(hide, forKey: "hideDesktopPet")
        sender.state = hide ? .off : .on
        if hide { pet.stop() } else { showPanels() }
    }
    @objc func showMain(_ sender: Any?) { mainWindow.deminiaturize(nil); mainWindow.makeKeyAndOrderFront(nil); showPanels() }
    @objc func closeCurrent(_ sender: Any?) { NSApp.keyWindow?.performClose(nil) }
    @objc func reload(_ sender: Any?) {
        if let child = NSApp.keyWindow?.contentView as? WKWebView, let url = child.url, isFileWindow(url) {
            loadWorkspace(child,url)
        } else {
            mainWebView.callAsyncJavaScript("return await window.refreshLibrary?.()",arguments:[:],in:nil,in:shelfWorld,completionHandler:nil)
        }
    }
    @objc func openBrowser(_ sender: Any?) { NSWorkspace.shared.open(workspaceURL) }
    @objc func about(_ sender: Any?) { alert("worktablet", "笔记与文件工作台\n悬浮文件随主窗口显示，切换应用时自动隐藏。\n图书馆保存在云端，工作台文稿保存在本机。") }
    @objc func zoomIn(_ sender: Any?) { zoom(1) }
    @objc func zoomOut(_ sender: Any?) { zoom(-1) }
    @objc func zoomFit(_ sender: Any?) { zoom(0) }
    func zoom(_ direction: Int) {
        if let panel = NSApp.keyWindow as? PhotoPanel { panel.card.zoom(direction); return }
        (NSApp.keyWindow?.contentView as? WKWebView)?.evaluateJavaScript("window.zhixuZoomFile?.(\(direction))", completionHandler: nil)
    }
    @objc func exportBackup(_ sender: Any?) {
        guard mainWebView.url != nil && !mainWebView.isLoading else { showShelf(nil); alert("正在打开工作台", "加载完毕后请再次选择导出。"); return }
        mainWebView.evaluateJavaScript("window.zhixuDownloadWorkspaceBackup?.()", completionHandler: nil)
    }
    @objc func importBackup(_ sender: Any?) {
        guard mainWebView.url != nil && !mainWebView.isLoading else { showShelf(nil); alert("正在打开工作台", "加载完毕后请再次选择导入。"); return }
        let panel = NSOpenPanel(); panel.canChooseFiles = true; panel.canChooseDirectories = false; panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.json, UTType(filenameExtension: "zhixu") ?? .data]
        beginRootSheet()
        panel.beginSheetModal(for: mainWindow) { [weak self] response in
            self?.endRootSheet()
            guard let self, response == .OK, let url = panel.url else { return }
            do {
                let data = try Data(contentsOf: url); guard data.count <= 180 * 1024 * 1024, let json = String(data: data, encoding: .utf8) else { throw CocoaError(.fileReadTooLarge) }
                self.mainWebView.callAsyncJavaScript("return await window.zhixuImportWorkspace(backup)", arguments: ["backup": json], in: nil, in: .page) { [weak self] result in
                    if case .failure = result { self?.alert("导入未完成", "请选择由工作台导出的 .zhixu 备份文件。现有内容不会被覆盖。") }
                }
            } catch { self.alert("无法读取备份", "请选择小于 180 MB 的工作台备份。") }
        }
    }
}
MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = WorkbenchApp()
    application.delegate = delegate
    application.run()
}
