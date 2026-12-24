import AppKit
import WebKit

final class WorkbenchWebView: WKWebView {
    var isQuestionActive = false
    var toolbarHeight: CGFloat = 0
    var sidebarWidth: CGFloat = 0
    var screenBounds: CGRect { window?.convertToScreen(convert(bounds,to:nil)) ?? .zero }
    func checkDrop(_ script:String, _ args:[String:Any]) async -> Bool {
        await withCheckedContinuation { continuation in
            callAsyncJavaScript(script,arguments:args,in:nil,in:.page) { result in
                continuation.resume(returning:(try? result.get()) as? Bool == true)
            }
        }
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        // A gesture may begin in a different file panel from the last active one.
        isQuestionActive || event?.modifierFlags.contains(.option) == true || super.acceptsFirstMouse(for:event)
    }
}

/// Resolve a screen gesture against the visible portions of the open files.
@MainActor
final class QuestionSession {
    var workspace: AgentRunner.Workspace?
    struct Mark {
        let source: String
        let text: String
        let markdown: String?
        var png:Data? = nil
    }
    struct Selection {
        let marks: [Mark]
        let missing: Int
        let timeout: Bool
        let error: String?
    }
    private final class Stroke {
        let id: String
        var pending = 0
        var hits: [(order:CGFloat, mark:Mark)] = []
        var images: [SelectionImage] = []
        var tasks: [Task<Void,Never>] = []
        var error: String?
        deinit { tasks.forEach { $0.cancel() } }
        init(id:String) { self.id = id }
    }
    typealias Recognizer = @MainActor (Data,Bool,BoxSelection.Mode?) async throws -> SelectionText
    private let recognize: Recognizer
    private let views = NSHashTable<WorkbenchWebView>.weakObjects()
    private let photos = NSHashTable<PhotoPanel>.weakObjects()
    private let lookup = ScreenInk()
    private var lookupID = 0
    private var lookupTask:Task<Void,Never>?
    private weak var armedView:WKWebView?
    private weak var lookupView:WorkbenchWebView?
    private var lookupPoints:[CGPoint] = []
    private var lookupEnd:TimeInterval?
    private var mouseMonitor:Any?
    private let clipboard:NSPasteboard
    private weak var hoverView:WorkbenchWebView?
    var acceptsDrop: ((WorkbenchWebView) -> Bool)?
    var onClearLookup: (() -> Void)?
    var onPhotoLookup: ((String,Bool) -> Void)?
    private var generation = 0
    private var active = false
    private var finishing = false
    private var strokes: [Stroke] = []
    private(set) var selection: Selection?
    private weak var owner: NSWindow?
    private(set) var agentPanel: AgentPanel?
    private var petHead: CGPoint?
    var onRecordingAnchor: ((CGPoint?) -> Void)?

    func followPet(_ head:CGPoint?) {
        petHead = head
        if head != nil && agentPanel == nil {
            _ = makePanel(in:nil,compact:true)
        } else {
            agentPanel?.followPet(head)
        }
        if let panel = agentPanel, panel.isCompact {
            if head == nil { panel.orderOut(nil) }
            else if !panel.isVisible { panel.orderFrontRegardless() }
        }
        positionRecording()
    }

    private func positionRecording() {
        onRecordingAnchor?(agentPanel?.isCompact == true ? petHead : nil)
    }
    let ink = ScreenInk()

    init(clipboard:NSPasteboard = .general,
         recognize:@escaping Recognizer = { try await DoubaoSelection.recognize($0,underline:$1,boxing:$2 != nil,classifyImages:$2 == .automatic) }) {
        self.recognize = recognize
        self.clipboard = clipboard
        mouseMonitor = NSEvent.addLocalMonitorForEvents(matching:[.leftMouseDown,.leftMouseDragged,.leftMouseUp]) { [weak self] event in
            MainActor.assumeIsolated { self?.observeLookup(event) }
            return event
        }
        ink.canStart = { [weak self] window, point in
            guard let self, self.active, window.attachedSheet == nil else { return false }
            if let panel = window as? PhotoPanel {
                panel.finishEntrance()
                return panel.viewportRect.contains(point)
            }
            guard let view = self.views.allObjects.first(where:{ $0.window === window }) else { return false }
            let frame = view.screenBounds
            return frame.contains(point) && point.x >= frame.minX + view.sidebarWidth && point.y < frame.maxY - view.toolbarHeight
                && !(point.x >= frame.maxX-18 && point.y < frame.minY+18)
        }
        ink.onStroke = { [weak self] id,points in self?.resolve(id,points) }
        ink.onEscape = { [weak self] in self?.end(cancel:true) }
        ink.onUndo = { [weak self] in self?.undo() }
    }
    func register(_ panel:PhotoPanel) {
        photos.add(panel)
        syncPhoto(panel)
        panel.card.onQuestion = { [weak self, weak panel] in
            self?.toggle(panel,boxing:false)
        }
        panel.card.onBox = { [weak self,weak panel] in self?.toggle(panel,boxing:true) }
        panel.card.onLookup = { [weak self,weak panel] event in
            guard let self, !self.active else { return }
            self.cancelLookup()
            self.onClearLookup?()
            self.lookup.beginLookup(event) { [weak self,weak panel] points in
                guard let self, let panel else { return }
                self.lookupImage(in:panel,points:points)
            }
        }
    }
    deinit { if let mouseMonitor { NSEvent.removeMonitor(mouseMonitor) } }

    func armLookup(in view:WKWebView) { armedView = view }

    // A page can indicate that the target is a picture, but never supply
    // arbitrary pixels or coordinates for an upload. Consume a real drag once.
    private func observeLookup(_ event:NSEvent) {
        guard !active, let window = event.window else { return }
        if event.type == .leftMouseDown {
            guard let view = views.allObjects.first(where:{ $0.window === window }) else { return }
            if lookupTask != nil {
                cancelLookup()
                onClearLookup?()
            }
            lookupView = nil
            lookupPoints.removeAll()
            lookupEnd = nil
            defer { armedView = nil }
            guard event.modifierFlags.contains(.option) || view === armedView else { return }
            lookupView = view
        }
        guard lookupView?.window === window else { return }
        lookupPoints.append(window.convertPoint(toScreen:event.locationInWindow))
        if event.type == .leftMouseUp { lookupEnd = ProcessInfo.processInfo.systemUptime }
    }

    func cancelLookup() {
        lookupID += 1
        lookupTask?.cancel()
        lookupTask = nil
        lookup.stop()
        for panel in photos.allObjects where panel.card.armed { panel.card.armed = false }
    }
    private func lookupImage(in window:NSWindow,points:[CGPoint]) {
        guard let crop = SelectionCrop(points,boxing:false) else { return }
        let covers = visibleWindows().prefix(while:{ $0 !== window }).map(\.frame)
        lookupTask?.cancel()
        lookupTask = Task { [weak self,weak window,recognize,id = lookupID] in
            guard let window else { return }
            do {
                let capture:SelectionImage?
                if let photo = window as? PhotoPanel,
                   let image = photo.card.photo.image?.cgImage(forProposedRect:nil,context:nil,hints:nil) {
                    let frame = photo.imageRect
                    let pieces = crop.visible(in:photo.viewportRect.intersection(frame),covers:covers)
                    capture = try await crop.capture(image,frame:frame,pieces:pieces,source:photo.sourceName)
                } else if let view = self?.views.allObjects.first(where:{ $0.window === window }) {
                    capture = try await crop.capture(view,frame:view.screenBounds,covers:covers)
                } else { return }
                try Task.checkCancellation()
                guard let capture else { throw SelectionError("请重新圈画") }
                let result = try await recognize(capture.png,capture.underline,nil)
                guard !Task.isCancelled, window.isVisible, self?.lookupID == id else { return }
                if result.text.isEmpty { throw SelectionError("没有识别到文字，请重新圈画") }
                self?.onPhotoLookup?(String(result.text.prefix(8192)),false)
            } catch {
                guard !Task.isCancelled, window.isVisible, self?.lookupID == id else { return }
                self?.onPhotoLookup?((error as? SelectionError)?.message ?? "云端识别失败，请重试",true)
            }
        }
    }
    private func syncPhoto(_ panel:PhotoPanel) {
        panel.card.questioning = active && ink.box == nil
        panel.card.boxing = active && ink.box != nil
    }
    private func toggle(_ window:NSWindow?,boxing:Bool) {
        if finishing {
            finishing = false
            strokes.removeAll()
            agentPanel?.display(marks:[],missing:0,timeout:false,error:nil)
        }
        if active {
            let wasBox = ink.box != nil
            end(cancel:wasBox || boxing)
            if wasBox == boxing { return }
        }
        cancelLookup()
        onClearLookup?()
        generation += 1
        active = true
        if boxing {
            let box = BoxSelection(clipboard:clipboard)
            box.onReset = { [weak self] in self?.strokes.removeAll() }
            box.onSelect = { [weak self] rect in self?.selectBox(rect) }
            box.onHover = { [weak self] point in self?.hover(point) }
            box.onDrop = { [weak self] point in self?.drop(point) }
            ink.box = box
        }
        views.allObjects.forEach(sync)
        photos.allObjects.forEach(syncPhoto)
        owner = window?.parent ?? window
        if NSApp.isActive { ink.resume(behind:owner) }
    }
    private func undo() {
        if let box = ink.box { strokes.removeAll(); box.reset(); return }
        if let id = ink.undo() { strokes.removeAll { $0.id == id } }
    }
    func suspend(keepingPet:Bool = false) {
        cancelLookup()
        ink.suspend()
        if !keepingPet || petHead == nil { agentPanel?.orderOut(nil) }
    }
    func resume() {
        if active { ink.resume(behind:owner) }
        resumeChat()
    }
    func resumeChat() {
        guard let panel = agentPanel, !panel.isCompact || petHead != nil else { return }
        if !panel.isVisible { panel.orderFrontRegardless() }
        positionRecording()
    }
    func resetDisplays() {
        ink.suspend()
        if active && NSApp.isActive { ink.resume(behind:owner) }
    }
    private func sync(_ view: WorkbenchWebView) {
        view.isQuestionActive = active
        view.callAsyncJavaScript("window.zhixuTextGesture?.setSession(session,boxing)",
            arguments:["session":active ? generation : 0,"boxing":ink.box != nil], in:nil, in:.page, completionHandler:nil)
    }

    func receive(_ action: String, _ body: [String:Any], from webView: WKWebView) {
        guard let view = webView as? WorkbenchWebView else { return }
        if action == "qaLayout" || action == "qaReady" {
            if let top = body["top"] as? Double, top.isFinite {
                view.toolbarHeight = min(400,max(0,top))
            }
            if let left = body["left"] as? Double, left.isFinite {
                view.sidebarWidth = min(400,max(0,left))
            }
            if action == "qaReady" {
                views.add(view)
                if active { sync(view) }
            }
            return
        }
        if action == "qaCancelLookup", lookupView === view {
            cancelLookup()
            onClearLookup?()
            return
        }
        if action == "qaLookupImage", !active, lookupView === view, let window = view.window,
           let end = lookupEnd, ProcessInfo.processInfo.systemUptime-end < 2 {
            lookupEnd = nil
            lookupImage(in:window,points:lookupPoints)
            return
        }
        guard let session = body["session"] as? Int else { return }
        if action == "qaToggle" || action == "qaBox" {
            guard session == (active ? generation : 0) else { sync(view); return }
            views.add(view)
            toggle(view.window,boxing:action == "qaBox")
            return
        }
        guard session == generation, active else { return }
        switch action {
        case "qaUndo": undo()
        case "qaCancel": end(cancel:true)
        default: break
        }
    }

    private func visibleWindows() -> [NSWindow] {
        var windows: [NSWindow] = []
        NSApp.enumerateWindows(options:.orderedFrontToBack) { window,_ in
            if window.isVisible && !window.isMiniaturized && !window.ignoresMouseEvents && !self.ink.isPaper(window) {
                windows.append(window)
            }
        }
        return windows
    }
    private func target(_ point:CGPoint) -> WorkbenchWebView? {
        guard let window = visibleWindows().first(where:{ $0.frame.contains(point) }),
              window.attachedSheet == nil,
              let view = views.allObjects.first(where:{ $0.window === window && !$0.isHiddenOrHasHiddenAncestor }),
              view.screenBounds.contains(point), acceptsDrop?(view) != false else { return nil }
        return view
    }
    private func hover(_ point:CGPoint?) {
        let view = point.flatMap(target)
        if hoverView !== view {
            hoverView?.evaluateJavaScript("window.zhixuNoteDrop?.preview(null)",completionHandler:nil)
            hoverView = view
        }
        guard let view, let point else { return }
        let frame = view.screenBounds
        view.callAsyncJavaScript("window.zhixuNoteDrop?.preview(x,y)",
            arguments:["x":point.x-frame.minX,"y":frame.maxY-point.y],in:nil,in:.page,completionHandler:nil)
    }
    private func drop(_ point:CGPoint) {
        guard let box = ink.box else { return }
        guard let view = target(point) else { box.endDrag(failed:true); return }
        let frame = view.screenBounds
        let location = ["x":point.x-frame.minX,"y":frame.maxY-point.y]
        Task { @MainActor in
            // A missed drop must not send the selection to a read-only file.
            let ready = await view.checkDrop("return window.zhixuNoteDrop?.accepts(x,y)",location)
            guard self.ink.box === box, box.dropping else { return }
            guard ready, self.target(point) === view else { box.endDrag(failed:true); return }
            var args: [String:Any] = location
            var parts = [[String:String]]()
            for mark in box.parts {
                if let png = mark.png {
                    guard let url = BoxSelection.noteImage(png) else {
                        box.endDrag()
                        box.failed("图片过大，请缩小选区")
                        return
                    }
                    parts.append(["image":url])
                } else { parts.append(["markdown":mark.markdown ?? mark.text]) }
            }
            args["parts"] = parts
            let inserted = await view.checkDrop("return window.zhixuNoteDrop?.insert(x,y,parts)",args)
            guard self.ink.box === box else { return }
            guard inserted else { box.endDrag(failed:true); return }
            self.end(cancel:true)
            view.window?.makeKeyAndOrderFront(nil)
            view.window?.makeFirstResponder(view)
        }
    }
    private func selectBox(_ r:CGRect) {
        strokes.removeAll()
        // A closed path uses the same visibility tests as a question lasso.
        let top = CGPoint(x:r.minX,y:r.maxY)
        resolve(UUID().uuidString,[top,CGPoint(x:r.maxX,y:r.maxY),CGPoint(x:r.maxX,y:r.minY),CGPoint(x:r.minX,y:r.minY),top])
    }
    private func finishBoxIfReady() {
        guard let box = ink.box, let stroke = strokes.first, stroke.pending == 0 else { return }
        if let error = stroke.error { strokes.removeAll(); box.failed(error); return }
        let marks = stroke.hits.sorted { $0.order < $1.order }.map(\.mark)
        strokes.removeAll()
        box.received(marks)
    }
    private func resolve(_ id:String, _ points:[CGPoint]) {
        let stroke = Stroke(id:id)
        strokes.append(stroke)
        guard let crop = SelectionCrop(points,boxing:ink.box != nil) else { finishBoxIfReady(); return }
        let candidates = views.allObjects
        var covers:[CGRect] = []
        for window in visibleWindows() {
            defer { covers.append(window.frame) }
            guard window.attachedSheet == nil else { continue }
            if let panel = window as? PhotoPanel {
                let frame = panel.imageRect
                let pieces = crop.visible(in:panel.viewportRect.intersection(frame),covers:covers)
                guard !pieces.isEmpty else { continue }
                let image = panel.card.photo.image?.cgImage(forProposedRect:nil,context:nil,hints:nil)
                capture(stroke) { [source = panel.sourceName] in
                    guard let image else { throw SelectionError("无法读取照片选区") }
                    return try await crop.capture(image,frame:frame,pieces:pieces,source:source)
                }
                continue
            }
            guard let view = candidates.first(where:{ $0.window === window }), !view.isHiddenOrHasHiddenAncestor else { continue }
            let frame = view.screenBounds
            guard !crop.visible(in:frame,covers:covers).isEmpty else { continue }
            capture(stroke) { [covers] in try await crop.capture(view,frame:frame,covers:covers) }
        }
        finishBoxIfReady()
    }

    // Freeze the image at mouse-up. Question strokes stay local until the
    // user finishes the session, so undo and Escape discard unsent crops.
    private func capture(_ stroke:Stroke, _ operation:@escaping @MainActor () async throws -> SelectionImage?) {
        stroke.pending += 1
        stroke.tasks.append(Task { [weak self,weak stroke] in
            do {
                try Task.checkCancellation()
                let image = try await operation()
                guard let self, let stroke else { return }
                if let image {
                    if let box = self.ink.box, box.mode == .picture || (box.mode == .automatic && image.picture) {
                        let mark = Mark(source:image.source,text:"",markdown:nil,png:image.png)
                        stroke.hits.append((image.order,mark))
                    } else if self.finishing || self.ink.box != nil { self.submit(image,for:stroke) }
                    else { stroke.images.append(image) }
                }
            } catch {
                stroke?.error = (error as? SelectionError)?.message ?? "无法读取选区，请重新圈画"
            }
            if let stroke { self?.complete(stroke) }
        })
    }

    private func submit(_ image:SelectionImage, for stroke:Stroke) {
        stroke.pending += 1
        stroke.tasks.append(Task { [weak self,weak stroke,recognize,mode = ink.box?.mode] in
            do {
                try Task.checkCancellation()
                let value = try await recognize(image.png,image.underline,mode)
                if mode == .automatic && value.kind == "image" {
                    let mark = Mark(source:image.source,text:"",markdown:nil,png:image.png)
                    stroke?.hits.append((image.order,mark))
                } else if !value.text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty {
                    let mark = Mark(source:image.source,text:value.text,markdown:value.markdown)
                    stroke?.hits.append((image.order,mark))
                }
            } catch {
                stroke?.error = (error as? SelectionError)?.message ?? "无法连接云端，请检查网络后重试"
            }
            if let stroke { self?.complete(stroke) }
        })
    }

    private func complete(_ stroke:Stroke) {
        stroke.pending -= 1
        if finishing { finishSelectionIfReady() }
        else { finishBoxIfReady() }
    }
    private func end(cancel:Bool) {
        active = false
        ink.stop()
        views.allObjects.forEach(sync)
        photos.allObjects.forEach(syncPhoto)
        if cancel { strokes.removeAll(); return }
        selection = nil
        finishing = true
        agentPanel?.beginSelection()
        for stroke in strokes {
            for image in stroke.images { submit(image,for:stroke) }
            stroke.images.removeAll()
        }
        finishSelectionIfReady()
        if finishing {
            DispatchQueue.main.asyncAfter(deadline:.now()+65) { [weak self, generation] in
                guard let self, self.generation == generation, self.finishing else { return }
                self.finishSelectionIfReady(timeout:true)
            }
        }
    }
    private func finishSelectionIfReady(timeout:Bool = false) {
        guard timeout || strokes.allSatisfy({ $0.pending == 0 }) else { return }
        finishing = false
        let marks = strokes.flatMap { $0.hits.sorted { $0.order < $1.order }.map(\.mark) }
        selection = Selection(marks:marks,missing:strokes.filter { $0.hits.isEmpty }.count,
                              timeout:timeout,error:strokes.compactMap(\.error).first)
        strokes.removeAll()
        attachSelection()
    }

    // Attaching context never expands or focuses the pet input.
    private func attachSelection() {
        guard let panel = agentPanel, let selection else { return }
        self.selection = nil
        panel.display(marks:selection.marks,missing:selection.missing,timeout:selection.timeout,error:selection.error)
    }

    func openAgent(in window:NSWindow?) {
        finishDrawing()
        let panel = agentPanel ?? makePanel(in:window,compact:false)
        panel.focusQuestion()
    }

    private func finishDrawing() {
        if active { end(cancel:ink.box != nil) }
    }

    private func makePanel(in window:NSWindow?,compact:Bool) -> AgentPanel {
        let panel = AgentPanel(clipboard:clipboard)
        panel.workspace = workspace
        agentPanel = panel
        panel.onLayoutChange = { [weak self] in self?.positionRecording() }
        panel.beforeSubmit = { [weak self] in self?.finishDrawing() }
        panel.onClose = { [weak self] in
            guard let self else { return }
            self.agentPanel = nil
            if self.finishing {
                self.finishing = false
                self.strokes.removeAll()
            }
            if let head = self.petHead { self.followPet(head) }
        }
        if let window, let screen = window.screen {
            let bounds = screen.visibleFrame.insetBy(dx:12,dy:12)
            let x = min(bounds.maxX-panel.frame.width,max(bounds.minX,window.frame.midX-panel.frame.width/2))
            let y = min(bounds.maxY-panel.frame.height,max(bounds.minY,window.frame.midY-panel.frame.height/2))
            panel.setFrameOrigin(NSPoint(x:x,y:y))
        } else { panel.center() }
        panel.followPet(petHead)
        panel.setCompact(compact)
        if finishing { panel.beginSelection() }
        else if selection != nil { attachSelection() }
        else { panel.display(marks:[],missing:0,timeout:false,error:nil) }
        return panel
    }
}

@MainActor
private final class PetQuestionField: NSTextField {
    override func acceptsFirstMouse(for event:NSEvent?) -> Bool { true }
}

@MainActor
final class AgentPanel: NSPanel, NSWindowDelegate {
    var workspace: AgentRunner.Workspace?
    var onClose: (() -> Void)?
    private let clipboard:NSPasteboard
    private var plainText = ""
    private(set) var selections:[[String:String]] = []
    private var history:[[String:String]] = []
    var onLayoutChange: (() -> Void)?
    var beforeSubmit: (() -> Void)?
    private let question = PetQuestionField()
    private lazy var fold = NSButton(title:"",target:self,action:#selector(toggleSize))
    private var expandedViews = [NSView]()
    private var expandedLayout = [NSLayoutConstraint]()
    private var compactLayout = [NSLayoutConstraint]()
    private(set) var isCompact = false
    private lazy var ask = NSButton(title:"",target:self,action:#selector(sendQuestion))
    private lazy var more = NSButton(image:NSImage(systemSymbolName:"plus.circle",accessibilityDescription:"更多操作")!,
                                     target:self,action:#selector(showMenu))
    private var longRunning = false
    private var currentDocument: String?
    private var agent:AgentRunner?
    private var task:Task<Void,Never>?
    let transcript = AgentChat()
    let controls = NSView()
    private let bubble = PetBubble()
    private var petHead: CGPoint?
    private var preferredSize = CGSize(width:410,height:330)
    private let count = NSTextField(labelWithString:"云端正在识别选区…")
    private lazy var copyButton = NSButton(title:"",target:self,action:#selector(copyAll))
    private var copyFeedback:Task<Void,Never>?
    private(set) var isWaiting = true
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    init(clipboard:NSPasteboard = .general) {
        self.clipboard = clipboard
        super.init(contentRect:NSRect(origin:.zero,size:preferredSize),
                   styleMask:[.borderless,.resizable,.nonactivatingPanel], backing:.buffered, defer:false)
        isReleasedWhenClosed = false
        title = "worktablet"
        isFloatingPanel = true
        level = .floating
        hidesOnDeactivate = true
        collectionBehavior = [.fullScreenAuxiliary,.ignoresCycle]
        delegate = self
        minSize = NSSize(width:320,height:195)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        animationBehavior = .none
        contentView = bubble
        bubble.fillColor = .windowBackgroundColor
        let root = controls
        root.frame = bubble.bounds
        root.autoresizingMask = [.width,.height]
        bubble.addSubview(root)
        let heading = NSTextField(labelWithString:title)
        heading.font = .systemFont(ofSize:13,weight:.semibold)
        let dismiss = NSButton(image:NSImage(systemSymbolName:"xmark.circle.fill",accessibilityDescription:"关闭对话")!,
                               target:self,action:#selector(performClose(_:)))
        dismiss.isBordered = false
        dismiss.contentTintColor = .secondaryLabelColor
        dismiss.toolTip = "结束对话，清空本次记录"
        fold.isBordered = false
        fold.contentTintColor = .secondaryLabelColor
        fold.imagePosition = .imageOnly
        fold.isHidden = true
        updateFold()
        count.textColor = .secondaryLabelColor
        count.font = .systemFont(ofSize:12)
        count.lineBreakMode = .byTruncatingTail
        count.setContentCompressionResistancePriority(.defaultLow,for:.horizontal)
        more.toolTip = "更多操作"
        more.isEnabled = false
        let copy = copyButton
        updateCopyAction("复制选区")
        copy.isEnabled = false
        for button in [copy,more,ask] {
            button.isBordered = false
            button.imagePosition = .imageOnly
            button.contentTintColor = .secondaryLabelColor
        }
        ask.contentTintColor = .systemTeal
        ask.imageScaling = .scaleProportionallyUpOrDown
        question.font = .systemFont(ofSize:14)
        question.placeholderString = "输入问题，回车发送"
        question.target = self
        question.action = #selector(submitInput)
        question.setAccessibilityLabel("输入问题")
        ask.isEnabled = false
        question.setContentCompressionResistancePriority(.defaultLow,for:.horizontal)
        expandedViews = [transcript,heading,dismiss,count,copy,more]
        for item in expandedViews + [question,ask,fold] {
            item.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(item)
        }
        compactLayout = [
            fold.leadingAnchor.constraint(equalTo:root.leadingAnchor,constant:12),
            fold.centerYAnchor.constraint(equalTo:root.centerYAnchor),
            question.leadingAnchor.constraint(equalTo:fold.trailingAnchor,constant:8),
            question.centerYAnchor.constraint(equalTo:root.centerYAnchor),
            question.trailingAnchor.constraint(equalTo:ask.leadingAnchor,constant:-6),
            ask.centerYAnchor.constraint(equalTo:root.centerYAnchor),
            ask.trailingAnchor.constraint(equalTo:root.trailingAnchor,constant:-10)
        ]
        expandedLayout = [
            fold.trailingAnchor.constraint(equalTo:dismiss.leadingAnchor,constant:-10),
            fold.centerYAnchor.constraint(equalTo:heading.centerYAnchor),
            heading.topAnchor.constraint(equalTo:root.topAnchor,constant:10),
            heading.leadingAnchor.constraint(equalTo:root.leadingAnchor,constant:16),
            dismiss.trailingAnchor.constraint(equalTo:root.trailingAnchor,constant:-13),
            dismiss.centerYAnchor.constraint(equalTo:heading.centerYAnchor),
            transcript.topAnchor.constraint(equalTo:heading.bottomAnchor,constant:9),
            transcript.leadingAnchor.constraint(equalTo:root.leadingAnchor,constant:2),
            transcript.trailingAnchor.constraint(equalTo:root.trailingAnchor,constant:-2),
            transcript.bottomAnchor.constraint(equalTo:question.topAnchor,constant:-12),
            more.leadingAnchor.constraint(equalTo:root.leadingAnchor,constant:12),
            more.centerYAnchor.constraint(equalTo:question.centerYAnchor),
            question.leadingAnchor.constraint(equalTo:more.trailingAnchor,constant:8),
            question.trailingAnchor.constraint(equalTo:ask.leadingAnchor,constant:-8),
            question.bottomAnchor.constraint(equalTo:root.bottomAnchor,constant:-15),
            ask.centerYAnchor.constraint(equalTo:question.centerYAnchor),
            ask.trailingAnchor.constraint(equalTo:root.trailingAnchor,constant:-12),
            count.leadingAnchor.constraint(equalTo:heading.trailingAnchor,constant:10),
            count.trailingAnchor.constraint(lessThanOrEqualTo:copy.leadingAnchor,constant:-6),
            count.centerYAnchor.constraint(equalTo:heading.centerYAnchor),
            copy.widthAnchor.constraint(equalToConstant:22),
            copy.heightAnchor.constraint(equalToConstant:22),
            copy.trailingAnchor.constraint(equalTo:fold.leadingAnchor,constant:-8),
            copy.centerYAnchor.constraint(equalTo:heading.centerYAnchor)
        ]
        NSLayoutConstraint.activate(expandedLayout + [
            ask.widthAnchor.constraint(equalToConstant:25),
            ask.heightAnchor.constraint(equalToConstant:25),
            fold.widthAnchor.constraint(equalToConstant:22),
            fold.heightAnchor.constraint(equalToConstant:22)
        ])
    }

    @objc private func toggleSize() {
        if isCompact { focusQuestion() }
        else { setCompact(true) }
    }

    func setCompact(_ compact:Bool) {
        guard compact != isCompact, !compact || petHead != nil else { return }
        NSLayoutConstraint.deactivate(isCompact ? compactLayout : expandedLayout)
        isCompact = compact
        expandedViews.forEach { $0.isHidden = compact }
        if compact { styleMask.remove(.resizable) } else { styleMask.insert(.resizable) }
        minSize = compact ? .zero : NSSize(width:320,height:195)
        question.isBezeled = false
        question.drawsBackground = false
        question.focusRingType = .none
        bubble.fillColor = compact ? .textBackgroundColor : .windowBackgroundColor
        updateFold()
        updateInput()
        followPet(petHead)
        NSLayoutConstraint.activate(compact ? compactLayout : expandedLayout)
        controls.layoutSubtreeIfNeeded()
        onLayoutChange?()
    }

    private func updateFold() {
        fold.toolTip = isCompact ? "展开对话" : "收起对话"
        fold.image = NSImage(systemSymbolName:isCompact ? "chevron.up.circle" : "chevron.down.circle",accessibilityDescription:fold.toolTip)
    }

    private func updateInput() {
        question.isBezeled = false
        question.drawsBackground = false
        question.focusRingType = .none
        question.placeholderString = agent != nil ? "可以先写下一问" :
            (selections.isEmpty ? "输入问题，回车发送" : "已选 \(selections.count) 段，输入问题")
        let busy = agent != nil
        let symbol = busy ? (longRunning ? "pause.circle.fill" : "stop.circle.fill") : "arrow.up.circle.fill"
        let action = busy ? (longRunning ? "暂停" : "停止") : "提问"
        setIcon(ask,symbol,action)
        ask.isEnabled = !isWaiting
        more.isEnabled = !busy && !isWaiting
        copyButton.isHidden = isCompact || !copyButton.isEnabled || isWaiting
    }

    func followPet(_ head:CGPoint?) {
        let changed = (petHead == nil) != (head == nil)
        petHead = head
        if changed {
            hidesOnDeactivate = head == nil
            collectionBehavior = head == nil ? [.fullScreenAuxiliary,.ignoresCycle] : [.canJoinAllSpaces,.fullScreenAuxiliary,.ignoresCycle]
            fold.isHidden = head == nil
        }
        isMovable = head == nil
        isMovableByWindowBackground = head == nil
        if let head, let screen = NSScreen.screens.first(where: { $0.frame.contains(head) }) ?? screen ?? NSScreen.main {
            let size = isCompact ? CGSize(width:320,height:46) : preferredSize
            bubble.follow(head,in:self,content:controls,size:size,screen:screen)
        } else {
            var rect = frame
            if !isCompact {
                rect.size = preferredSize
                if let area = (screen ?? NSScreen.main)?.visibleFrame {
                    rect.origin.x = max(area.minX,min(rect.minX,area.maxX-rect.width))
                    rect.origin.y = max(area.minY,min(rect.minY,area.maxY-rect.height))
                }
            }
            bubble.place(in:self,content:controls,frame:rect)
        }
    }

    func windowDidEndLiveResize(_ notification:Notification) {
        preferredSize = bubble.body.size
        followPet(petHead)
    }

    func beginSelection() {
        isWaiting = true
        selections.removeAll()
        updateInput()
        copyButton.isEnabled = false
        count.stringValue = "正在准备选区…"
    }

    func display(marks:[QuestionSession.Mark],missing:Int,timeout:Bool,error:String?) {
        isWaiting = false
        selections = marks.map { ["source":$0.source,"text":$0.text] }
        updateInput()
        plainText = marks.map(\.text).joined(separator:"\n\n")
        updateCopyAction("复制选区")
        copyButton.isEnabled = !plainText.isEmpty
        transcript.showHint(marks.isEmpty ? "" : "已附上圈选内容")
        let status = marks.isEmpty ? "" : "已选 \(marks.count) 段"
        updateInput()
        count.stringValue = error ?? (timeout ? "部分内容识别超时，请重试" :
            (missing == 0 ? status : "\(status) · \(missing) 笔未识别"))
        count.toolTip = count.stringValue
        if isKeyWindow && agent == nil { makeFirstResponder(question) }
    }
    func focusQuestion() {
        setCompact(false)
        makeKeyAndOrderFront(nil)
        makeFirstResponder(question)
    }

    private func stopAgent() {
        if let partial = transcript.interrupt() {
            plainText = partial
            updateCopyAction("复制片段")
        }
        copyButton.isEnabled = !isWaiting && !plainText.isEmpty
        transcript.plan(nil)
        task?.cancel()
        agent?.stop()
        agent = nil
        longRunning = false
        task = nil
        updateInput()
    }

    @objc private func showMenu() {
        guard agent == nil, !isWaiting else { return }
        let menu = NSMenu()
        menu.addItem(withTitle:"导入 PDF…",action:#selector(choosePDF),keyEquivalent:"").target = self
        menu.addItem(withTitle:"查看任务…",action:#selector(listTasks),keyEquivalent:"").target = self
        menu.addItem(.separator())
        let approval = menu.addItem(withTitle:"自动允许所有工具调用",action:#selector(toggleToolApproval),keyEquivalent:"")
        approval.target = self
        approval.state = AgentRunner.autoApproveTools ? .on : .off
        approval.toolTip = "在这台 Mac 上直接执行书库读写、下载、记忆和云端识图等操作。"
        menu.popUp(positioning:nil,at:NSPoint(x:0,y:more.bounds.height),in:more)
    }

    @objc private func toggleToolApproval() {
        AgentRunner.autoApproveTools.toggle()
    }

    @objc private func choosePDF() {
        guard !isWaiting, agent == nil else { return }
        let picker = NSOpenPanel()
        picker.allowedContentTypes = [.pdf]
        picker.prompt = "解析并保存索引"
        picker.message = AgentRunner.autoApproveTools
            ? "索引保存在本机。扫描页会自动发往云端识别，可能产生费用。"
            : "在本机保存整本 PDF 的文字和向量。扫描页发送给云端前会单独确认。"
        let visionAll = NSButton(checkboxWithTitle:"公式较多，用云端转写所有非空页（按页发送，可能产生费用）",target:nil,action:nil)
        visionAll.sizeToFit()
        picker.accessoryView = visionAll
        picker.isAccessoryViewDisclosed = true
        guard picker.runModal() == .OK, let url = picker.url else { return }
        runQuestion("导入 " + url.lastPathComponent,localPDF:url.path,visionAll:visionAll.state == .on)
    }

    @objc private func listTasks() {
        guard !isWaiting, agent == nil else { return }
        let runner = AgentRunner()
        more.isEnabled = false
        Task { [weak self] in
            guard let self else { return }
            defer { if self.agent == nil { self.more.isEnabled = true } }
            do {
                _ = try await runner.run(["taskCommand":"list"],confirm:{ _ in false })
                guard self.isVisible, self.agent == nil else { return }
                let menu = NSMenu()
                if runner.tasks.isEmpty { menu.addItem(withTitle:"暂无任务",action:nil,keyEquivalent:"") }
                let states = ["done":"完成","running":"运行中","paused":"已暂停","failed":"未完成","cancelled":"已取消","review":"待核对","pending":"等待中"]
                for info in runner.tasks {
                    guard let id = info["id"] as? String, let title = info["title"] as? String,
                          let state = info["state"] as? String else { continue }
                    let row = menu.addItem(withTitle:"\(states[state] ?? state)  \(info["completed"] as? Int ?? 0)/\(info["total"] as? Int ?? 0)   \(title.prefix(28))",action:nil,keyEquivalent:"")
                    let submenu = NSMenu()
                    row.submenu = submenu
                    func add(_ label:String,_ command:String) {
                        let item = submenu.addItem(withTitle:label,action:#selector(AgentPanel.manageTask(_:)),keyEquivalent:"")
                        item.target = self
                        item.representedObject = ["taskId":id,"taskCommand":command,"label":label]
                    }
                    add("查看任务","status")
                    if ["paused","failed","pending"].contains(state) { add("继续执行","resume") }
                    if state == "review" { add("已核对，操作确实生效","confirm-applied") }
                    if state == "running" { add("暂停","pause") }
                    if !["done","cancelled"].contains(state) { add("取消任务","cancel") }
                    if state != "running" { add("删除本机记录","remove") }
                }
                menu.popUp(positioning:nil,at:NSPoint(x:0,y:self.more.bounds.height),in:self.more)
            } catch { self.count.stringValue = "无法读取任务" }
        }
    }

    @objc private func manageTask(_ sender:NSMenuItem) {
        guard var args = sender.representedObject as? [String:String],
              let command = args["taskCommand"],let title = args.removeValue(forKey:"label"),
              !isWaiting,agent == nil else { return }
        if command == "cancel" || command == "remove" || command == "confirm-applied" {
            let alert = NSAlert()
            alert.messageText = title+"？"
            alert.informativeText = command == "confirm-applied" ? "只在已检查目标、内容及版本，且确认该步骤完整生效时选择。恢复任务将跳过这一步。" : "已执行的操作不会撤回。"
            alert.addButton(withTitle:"返回")
            alert.addButton(withTitle:"确定")
            guard alert.runModal() == .alertSecondButtonReturn else { return }
        }
        runQuestion(title,control:args)
    }

    // Return in a draft must never invoke the stop/pause action.
    @objc private func submitInput() {
        guard agent == nil else { return }
        sendQuestion()
    }

    @objc private func sendQuestion() {
        if let agent {
            if longRunning {
                count.stringValue = "正在保存进度…"
                ask.isEnabled = false
                agent.stop()
            } else { stopAgent(); count.stringValue = "已停止，已提交的操作请在图书馆核对" }
            return
        }
        let prompt = question.stringValue.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }
        beforeSubmit?()
        guard !isWaiting else { return }
        runQuestion(prompt)
    }

    func runQuestion(_ prompt:String,localPDF:String?=nil,visionAll:Bool=false,control:[String:String]?=nil) {
        guard !isWaiting, agent == nil else { return }
        setCompact(false)
        if localPDF == nil && control == nil { question.stringValue = "" }
        let runner = AgentRunner()
        runner.workspace = workspace
        agent = runner
        if isKeyWindow && question.currentEditor() == nil { makeFirstResponder(question) }
        transcript.append(role:"question",source:prompt)
        runner.onDelta = { [weak self,weak runner] text in
            guard let self, self.agent === runner else { return }
            self.transcript.receive(text)
            self.copyButton.isEnabled = text == nil && !self.isWaiting && !self.plainText.isEmpty
            self.copyButton.isHidden = self.isCompact || !self.copyButton.isEnabled
        }
        runner.onTask = { [weak self,weak runner] info in
            guard let self,self.agent === runner else { return }
            self.longRunning = true
            self.updateInput()
            self.transcript.plan(info)
        }
        runner.onProgress = { [weak self,weak runner] status in
            guard let self, self.agent === runner else { return }
            self.count.stringValue = status
            self.count.toolTip = status
        }
        longRunning = control?["taskCommand"] == "resume"
        updateInput()
        count.stringValue = localPDF == nil ? "思考中…" : "正在读取 PDF…"
        var input:[String:Any] = ["prompt":prompt,"selections":selections,"history":Array(history.suffix(6))]
        if let currentDocument { input["currentDocument"] = currentDocument }
        if let localPDF { input = ["localPDF":localPDF,"visionAll":visionAll] }
        if let control { input = control }
        task = Task { [weak self] in
            do {
                let answer = try await runner.run(input,confirm:AgentRunner.confirm)
                guard let self, self.agent === runner else { return }
                if let source = runner.importedSource { self.currentDocument = source }
                else if control == nil && (runner.taskInfo == nil || runner.taskInfo?["state"] as? String == "done") { self.history.append(["question":prompt,"answer":answer]) }
                self.transcript.append(role:"answer",source:answer)
                self.plainText = answer
                self.updateCopyAction("复制回答")
                self.copyButton.isEnabled = true
                self.count.stringValue = self.currentDocument?.components(separatedBy:" · 索引 ID ").first ?? ""
                self.count.toolTip = self.currentDocument ?? self.count.stringValue
                if let info = runner.taskInfo {
                    let state = info["state"] as? String ?? ""
                    let labels = ["done":"任务已完成","paused":"已暂停","review":"待核对","failed":"未完成","cancelled":"已取消"]
                    self.count.stringValue = (labels[state] ?? "任务")+""
                    self.count.toolTip = info["id"] as? String
                }
                self.stopAgent()
                if self.isKeyWindow && self.question.currentEditor() == nil { self.makeFirstResponder(self.question) }
            } catch {
                guard let self, self.agent === runner else { return }
                self.stopAgent()
                self.count.stringValue = (error as? SelectionError)?.message ?? "暂时无法回答，请重试"
                self.count.toolTip = self.count.stringValue
            }
        }
    }
    // Changing a button title can put AppKit back into image-and-text mode.
    private func setIcon(_ button:NSButton, _ symbol:String, _ label:String) {
        button.image = NSImage(systemSymbolName:symbol,accessibilityDescription:label)
        button.imagePosition = .imageOnly
        button.setAccessibilityLabel(label)
        button.toolTip = label
    }

    private func updateCopyAction(_ label:String) {
        copyFeedback?.cancel()
        copyFeedback = nil
        setIcon(copyButton,"doc.on.doc",label)
    }

    @objc private func copyAll(_ sender: NSButton) {
        clipboard.clearContents()
        guard clipboard.setString(plainText,forType:.string) else { return }
        copyFeedback?.cancel()
        let action = sender.accessibilityLabel() ?? "复制"
        sender.image = NSImage(systemSymbolName:"checkmark",accessibilityDescription:"已复制")
        sender.toolTip = "已复制"
        copyFeedback = Task { [weak self] in
            try? await Task.sleep(for:.milliseconds(950))
            guard !Task.isCancelled, let self else { return }
            self.setIcon(self.copyButton,"doc.on.doc",action)
        }
    }
    override func performClose(_ sender:Any?) { close() }
    override func cancelOperation(_ sender: Any?) {
        if petHead == nil { close() }
        else if !isCompact { setCompact(true) }
        else { makeFirstResponder(nil) }
    }
    override func close() {
        stopAgent()
        super.close()
        onClose?()
    }
}
