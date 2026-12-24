import AppKit

struct RecordingEvent: Decodable {
    let id: String, state: String
    let ms: Double, started: Double, updated: Double
    let sourceSHA256: String?
    let liveBytes: Int?
    let streamed: Bool?
    let levels: [UInt8]
    var stage: String {
        let age = Date().timeIntervalSince1970*1000 - updated
        if state == "recording" && age > 3500 { return "interrupted" }
        if state == "transferring" && age > 28000 { return "pending" }
        return state
    }
}

// Only the meter is live during capture. The second animation represents local processing.
@MainActor
final class VoiceWave: NSView {
    var values: [UInt8] = []
    var live = false
    var lastSample = 0.0
    override func draw(_ dirtyRect: NSRect) {
        let count = Int(bounds.width / 4)
        guard count > 1 else { return }
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let now = Date().timeIntervalSince1970
        let offset = live && !reduced ? min(1, max(0, (now*1000-lastSample)/80)) : 0
        let tint = live ? NSColor(calibratedRed:0.04, green:0.61, blue:0.48, alpha:1) :
                          NSColor(calibratedRed:0.18, green:0.48, blue:0.84, alpha:1)
        for index in 0...count {
            let i = values.count-count+index
            let amplitude = values.indices.contains(i) ? Double(values[i])/255 : 0
            let phase = reduced ? 0 : now*5
            let pulse = (1 + cos(Double(index)*0.31 - phase))/2
            let level = live ? amplitude : (0.16 + 0.55*pulse) * (0.45 + amplitude*0.55)
            let h = 2.5 + (bounds.height-3)*level
            let x = (Double(index)+0.5-offset)*bounds.width/Double(count)
            tint.withAlphaComponent(0.32 + 0.68 * min(1,level*2)).setFill()
            NSBezierPath(roundedRect:CGRect(x:x-1.25,y:bounds.midY-h/2,width:2.5,height:h),
                         xRadius:1.25,yRadius:1.25).fill()
        }
    }
}

@MainActor
private final class TranscriptView: NSTextView {
    override func menu(for event: NSEvent) -> NSMenu? { window?.contentView?.menu }
}

@MainActor
final class RecordingBar: NSPanel {
    private weak var owner: NSWindow?
    private var centerFraction: CGFloat = 0.5
    private var contentTop: CGFloat = 170
    private var rightInset: CGFloat = 0
    private var suspended = false
    private let bubble = PetBubble()
    private var bodySize = NSSize(width:247,height:36)
    private var petHead: CGPoint?
    private var promptFrame: CGRect?
    let root: URL, directory: URL
    let wave = VoiceWave()
    override var canBecomeKey: Bool { true }
    private let scroll = NSScrollView()
    private let text = TranscriptView()
    private let closeButton = NSButton()
    private var hovering = false
    private enum Result {
        case working(String), done(String), problem(String)
    }
    private var results = [String:Result]()
    private var streams = [String:LocalTranscription.Live]()
    private var previews = [String:String]()
    private var queue: [RecordingEvent] = []
    private var busy = false
    let strip = NSView()
    private let defaults = UserDefaults.standard
    private var mapping = [String:String]()
    private var records = [String:RecordingEvent]()
    private var seen = [String:Date]()
    private var page: String?
    private var current: String?
    // A transient lookup never becomes a recording or enters the transcript store.
    private var gesture: (text: String, notice: Bool)?
    var onGestureDismiss: (() -> Void)?
    private var list: [String] = []
    private var scanTime: Date?
    private var lastStage = ""
    private var timer: Timer?
    private var animation: Timer?
    init(root: URL, owner: NSWindow) {
        self.owner = owner
        self.root = root
        directory = root.appendingPathComponent(".workbench-audio",isDirectory:true)
        super.init(contentRect:CGRect(x:0,y:0,width:247,height:36),
                   styleMask:[.borderless,.nonactivatingPanel], backing:.buffered, defer:false)
        isReleasedWhenClosed = false
        animationBehavior = .none
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isMovable = false
        // File and photo panels use .normal. Keep this utility above them only in Zhixu.
        isFloatingPanel = true
        becomesKeyOnlyIfNeeded = true
        hidesOnDeactivate = true
        level = .floating
        collectionBehavior = [.fullScreenAuxiliary, .ignoresCycle]
        contentView = bubble
        bubble.wantsLayer = true
        bubble.addSubview(strip)
        mapping = defaults.dictionary(forKey:"workglass.recording.pages.v1") as? [String:String] ?? [:]
        strip.wantsLayer = true
        strip.addTrackingArea(NSTrackingArea(rect:.zero,options:[.inVisibleRect,.mouseEnteredAndExited,.activeInActiveApp],
                                              owner:self,userInfo:nil))
        strip.addSubview(wave)
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.scrollerStyle = .overlay
        scroll.autohidesScrollers = true
        text.isEditable = false
        text.isSelectable = true
        text.isRichText = false
        text.drawsBackground = false
        text.isVerticallyResizable = true
        text.isHorizontallyResizable = false
        text.textContainer?.lineFragmentPadding = 0
        text.textContainer?.widthTracksTextView = true
        text.textContainer?.lineBreakMode = .byWordWrapping
        text.font = .systemFont(ofSize:14)
        text.insertionPointColor = .clear
        text.setAccessibilityLabel("语音转写")
        scroll.documentView = text
        strip.addSubview(scroll)
        closeButton.isBordered = false
        closeButton.title = ""
        closeButton.image = NSImage(systemSymbolName:"xmark", accessibilityDescription:"关闭小窗")?
            .withSymbolConfiguration(.init(pointSize:10,weight:.medium))
        closeButton.contentTintColor = .gray
        closeButton.toolTip = "关闭小窗"
        closeButton.target = self
        closeButton.action = #selector(dismiss)
        strip.addSubview(closeButton)
        timer = Timer.scheduledTimer(withTimeInterval:0.075,repeats:true) { [weak self] _ in
            MainActor.assumeIsolated { self?.poll() }
        }
    }
    required init?(coder:NSCoder) { fatalError() }
    override func mouseEntered(with event: NSEvent) {
        hovering = true
        closeButton.isHidden = wave.live
    }
    override func mouseExited(with event: NSEvent) {
        hovering = false
        closeButton.isHidden = true
    }

    private func layoutStrip(message: String, moving: Bool, placeholder: Bool) {
        let width: CGFloat
        if petHead != nil {
            let measured = (message as NSString).size(withAttributes:[.font:text.font!]).width
            width = moving ? 192 : min(268,max(106,ceil(measured)+40))
        } else {
            width = message.isEmpty ? 247 : 296
        }
        let textWidth = width - 38
        let changed = text.string != message
        if changed { text.string = message }
        text.textColor = placeholder ? NSColor(white:0.4,alpha:1) : NSColor(white:0.12,alpha:1)
        text.setFrameSize(NSSize(width:textWidth,height:max(20,text.frame.height)))
        var lines: CGFloat = 0
        if !message.isEmpty, let manager = text.layoutManager, let container = text.textContainer {
            manager.ensureLayout(for:container)
            lines = max(20,ceil(manager.usedRect(for:container).height)+2)
        }
        let visibleHeight = min(158,lines)
        let height = (moving ? 36 : 0) + (lines > 0 ? visibleHeight + (moving ? 9 : 16) : 0)
        let size = NSSize(width:width,height:height)
        if bodySize != size || strip.frame.size != size {
            bodySize = size
            positionPanel()
        }
        wave.isHidden = !moving
        wave.frame = CGRect(x:16,y:height-30,width:width-(wave.live ? 32 : 38),height:24)
        wave.needsDisplay = moving
        scroll.isHidden = lines == 0
        scroll.frame = CGRect(x:14,y:moving ? 9 : 8,width:textWidth,height:visibleHeight)
        text.setFrameSize(NSSize(width:textWidth,height:lines))
        if changed && lines > 0 {
            text.scrollRangeToVisible(NSRange(location:moving ? (message as NSString).length : 0, length:0))
        }
        closeButton.frame = CGRect(x:width-23,y:height-28,width:20,height:20)
        closeButton.isHidden = wave.live || !hovering
    }
    func followPet(_ head: CGPoint?, above input:CGRect? = nil) {
        promptFrame = input
        let modeChanged = (petHead == nil) != (head == nil)
        petHead = head
        guard current != nil || gesture != nil else { return }
        if modeChanged { refresh() }
        positionPanel()
    }

    func positionPanel() {
        guard let owner, let content = owner.contentView else { return }
        let w = bodySize.width, h = bodySize.height
        if let head = petHead,
           let screen = NSScreen.screens.first(where: { $0.frame.contains(head) }) ?? owner.screen ?? NSScreen.main {
            if let promptFrame {
                // Keep the input accessible even while a transcription is visible.
                let safe = screen.visibleFrame.insetBy(dx:6,dy:6)
                let x = min(safe.maxX-w,max(safe.minX,promptFrame.midX-w/2))
                let top = promptFrame.maxY + 4
                if top+h <= safe.maxY || !promptFrame.contains(CGPoint(x:head.x,y:promptFrame.midY)) {
                    let y = top+h <= safe.maxY ? top : max(safe.minY,promptFrame.minY-h-4)
                    bubble.place(in:self,content:strip,frame:CGRect(x:x,y:y,width:w,height:h))
                    return
                }
                // A prompt just beneath the menu bar leaves no room above.
                // Use the normal in-window location rather than covering the pet.
            } else {
                bubble.follow(head,in:self,content:strip,size:bodySize,screen:screen)
                return
            }
        }
        let area = owner.convertToScreen(content.convert(content.bounds,to:nil))
        let desiredX = rightInset > 0 ? area.maxX-rightInset-w : area.minX+area.width*centerFraction-w/2
        let x = min(area.maxX-w-12, max(area.minX+12, desiredX))
        let y = max(area.minY+12, area.maxY-contentTop-h)
        var origin = CGPoint(x:x.rounded(),y:y.rounded())
        if let screen = (owner.screen ?? NSScreen.main)?.visibleFrame {
            origin.x = max(screen.minX, min(origin.x, screen.maxX-w))
            origin.y = max(screen.minY, min(origin.y, screen.maxY-h))
        }
        bubble.place(in:self,content:strip,frame:CGRect(origin:origin,size:bodySize))
    }
    func suspend() {
        suspended = true
        orderOut(nil)
    }
    func resume() {
        suspended = false
        present()
    }
    private func present() {
        guard !suspended, current != nil || gesture != nil, let owner, NSApp.isActive, owner.isVisible,
              !owner.isMiniaturized, !isVisible else { return }
        positionPanel()
        orderFront(nil)
    }
    func select(_ id: String, center:CGFloat, contentTop:CGFloat, rightInset:CGFloat) {
        centerFraction = min(1,max(0,center))
        self.contentTop = max(0,contentTop)
        self.rightInset = max(0,rightInset)
        if isVisible { positionPanel() }
        guard page != id else { return }
        clearGesture()
        if page == nil {
            // An offline or still-loading web view must not delay local recognition.
            scanTime = nil
            seen.removeAll()
        }
        page = id
        poll()
        refresh()
    }
    func poll() {
        var inbox = directory
        inbox.removeAllCachedResourceValues()
        let now = try? inbox.resourceValues(forKeys:[.contentModificationDateKey,.isSymbolicLinkKey])
        if let stamp = now?.contentModificationDate, now?.isSymbolicLink == false, stamp != scanTime {
            scanTime = stamp
            let keys: Set<URLResourceKey> = [.contentModificationDateKey,.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey]
            let entries = (try? FileManager.default.contentsOfDirectory(at:directory,includingPropertiesForKeys:Array(keys))) ?? []
            var changed = false, assigned = false
            for file in entries where file.pathExtension == "json" {
                let id = file.deletingPathExtension().lastPathComponent
                guard id.range(of:#"^[0-9a-f]{32}$"#,options:.regularExpression) != nil,
                      let info = try? file.resourceValues(forKeys:keys), info.isRegularFile == true, info.isSymbolicLink == false,
                      let date = info.contentModificationDate, date != seen[id], (info.fileSize ?? Int.max) < 4096,
                      let data = try? Data(contentsOf:file), let event = try? JSONDecoder().decode(RecordingEvent.self,from:data),
                      event.id == id, event.levels.count <= 250, (0...20000).contains(event.ms) else { continue }
                if let page, mapping[id] == nil { mapping[id] = page; assigned = true }
                seen[id] = date
                if event.stage == "recording", let bytes = event.liveBytes, (1...640000).contains(bytes),
                   #available(macOS 26, *) {
                    if streams[id] == nil {
                        streams[id] = LocalTranscription.Live(service:LocalTranscription(root:root),id:id) { [weak self] partial in
                            guard let self, self.streams[id] != nil else { return }
                            self.previews[id] = partial
                            if self.current == id { self.refresh() }
                        }
                    }
                    streams[id]?.advance(to:bytes)
                } else if event.state != "saved" || event.streamed != true {
                    stopStream(id)
                }
                if event.state == "saved" {
                    let cached = root.appendingPathComponent(".workbench-transcripts/\(id).json")
                    if event.sourceSHA256 != nil || FileManager.default.fileExists(atPath:cached.path) {
                        // An ACK retry may have recreated a WAV after the first cleanup.
                        let repeated = records[id]?.state == "saved" || mapping[id] == "!closed"
                        if results[id] == nil || (repeated && event.sourceSHA256 != nil) { enqueue(event) }
                    } else {
                        results[id] = .problem("旧录音已保留，右键可转写")
                    }
                }
                if page != nil && mapping[id] != "!closed" { records[id] = event; changed = true }
            }
            if assigned { defaults.set(mapping,forKey:"workglass.recording.pages.v1") }
            if changed { refresh(newArrival:assigned) }
        }
        for id in Array(streams.keys) where seen[id].map({ Date().timeIntervalSince($0) > 4 }) == true {
            if records[id]?.state != "saved" { stopStream(id) }
        }
        if let current, let event = records[current], event.stage != lastStage { refresh() }
    }
    func showGesture(_ value: String, notice: Bool) {
        gesture = (value,notice)
        refresh()
    }
    func clearGesture() {
        guard gesture != nil else { return }
        gesture = nil
        text.string = ""
        onGestureDismiss?()
        refresh()
    }
    private func refresh(newArrival: Bool = false, selected: String? = nil) {
        list = records.values.filter { mapping[$0.id] == page || mapping[$0.id] == "" }
            .sorted { $0.started < $1.started }.map { $0.id }
        let id = selected ?? ((newArrival || !list.contains(current ?? "")) ? list.last : current)
        if id != current {
            current = id
            text.string = ""
            hovering = false
        }
        if newArrival, gesture != nil {
            gesture = nil
            onGestureDismiss?()
        }
        if let gesture {
            lastStage = id.flatMap { records[$0]?.stage } ?? ""
            animation?.invalidate(); animation = nil
            wave.live = false
            text.setAccessibilityLabel("圈画取词")
            layoutStrip(message:gesture.text, moving:false, placeholder:gesture.notice)
            let menu = NSMenu()
            if !gesture.notice {
                menu.addItem(withTitle:"复制文字", action:#selector(copyText), keyEquivalent:"").target = self
            }
            menu.addItem(withTitle:"清除圈画", action:#selector(dismiss), keyEquivalent:"").target = self
            strip.menu = menu
            bubble.menu = menu
            present()
            return
        }
        text.setAccessibilityLabel("语音转写")
        guard let id, let event = records[id], let index = list.firstIndex(of:id) else {
            orderOut(nil)
            animation?.invalidate(); animation = nil
            return
        }
        let stage = event.stage
        lastStage = stage
        wave.values = event.levels
        wave.live = stage == "recording"
        wave.lastSample = event.updated
        var moving = wave.live || stage == "transferring"
        var placeholder = false
        var message = ""
        var retry = false
        switch stage {
        case "recording": message = previews[id] ?? ""
        case "transferring": message = "正在补传录音…"; placeholder = true
        case "saved":
            switch results[id] {
            case .done(let value): message = value
            case .working(let partial):
                moving = true
                message = previews[id] ?? partial
                placeholder = message.isEmpty
                if placeholder { message = "正在识别…" }
            case .problem(let detail): message = detail; retry = true
            case nil: message = "等待识别…"; placeholder = true
            }
        case "pending": message = "等待眼镜通过 Wi-Fi 传输"
        case "interrupted": message = "连接中断，等待录音"
        default: message = "录音失败，请重新录入"
        }
        layoutStrip(message:message, moving:moving, placeholder:placeholder)
        if !wave.live {
            let menu = NSMenu()
            func item(_ title:String,_ selector:Selector) {
                let item = menu.addItem(withTitle:title,action:selector,keyEquivalent:"")
                item.target = self
            }
            if retry { item("重新转写", #selector(retryCurrent)) }
            if stage == "saved" && !placeholder && !retry { item("复制文字", #selector(copyText)) }
            if index > 0 { item("上一段", #selector(previous)) }
            if index+1 < list.count { item("下一段", #selector(following)) }
            item("关闭小窗", #selector(dismiss))
            strip.menu = menu
        } else { strip.menu = nil }
        bubble.menu = strip.menu
        if newArrival && !suspended && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            let appear = CABasicAnimation(keyPath:"opacity")
            appear.fromValue = 0; appear.toValue = 1; appear.duration = 0.18
            bubble.layer?.add(appear,forKey:"appear")
        }
        present()
        if !moving || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            animation?.invalidate(); animation = nil
        } else if animation == nil {
            animation = Timer.scheduledTimer(withTimeInterval:1/30.0,repeats:true) { [weak self] _ in
                MainActor.assumeIsolated { self?.wave.needsDisplay = true }
            }
        }
    }

    private func stopStream(_ id: String) {
        streams.removeValue(forKey:id)?.cancel()
        previews.removeValue(forKey:id)
    }

    private func enqueue(_ event: RecordingEvent) {
        if case .working = results[event.id] { return }
        results[event.id] = .working("")
        queue.append(event)
        guard !busy else { return }
        busy = true
        Task {
            let service = LocalTranscription(root:root)
            while !queue.isEmpty {
                let job = queue.removeFirst()
                let id = job.id
                do {
                    let result = try await service.run(id:id,digest:job.sourceSHA256,live:streams[id]) { [weak self] partial in
                        guard let self else { return }
                        self.results[id] = .working(partial)
                        if self.current == id { self.refresh() }
                    }
                    results[id] = .done(result)
                } catch {
                    results[id] = .problem((error as? LocalTranscription.Failure)?.message ?? "转写或保存失败，右键重试")
                }
                stopStream(id)
                if current == id { refresh() }
            }
            busy = false
        }
    }
    @objc private func retryCurrent() {
        guard let current, let event = records[current], case .problem = results[current] else { return }
        enqueue(event)
        refresh()
    }
    @objc private func copyText() {
        let selection = text.selectedRange()
        let value = selection.length == 0 ? text.string : (text.string as NSString).substring(with:selection)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value,forType:.string)
    }
    private func move(_ offset: Int) {
        guard let current, let i = list.firstIndex(of:current), list.indices.contains(i+offset) else { return }
        refresh(selected:list[i+offset])
    }
    @objc func previous() { move(-1) }
    @objc func following() { move(1) }
    @objc func dismiss() {
        if gesture != nil { clearGesture(); return }
        guard let current, records[current]?.stage != "recording" else { return }
        mapping[current] = "!closed"
        defaults.set(mapping,forKey:"workglass.recording.pages.v1")
        records.removeValue(forKey:current)
        refresh()
    }
}
