import AppKit
import ImageIO
import QuartzCore

// AppKit draws above the main editor, outside the remote page's DOM and storage.
@MainActor
final class PhotoShelf: NSView {
    var onOpen: ((PhotoPanel) -> Void)?
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        let target = super.hitTest(point)
        return target === self ? nil : target
    }
    struct Capture: Decodable {
        let version: Int, id: String, name: String, receivedAt: Int64, type: String, data: Data
    }
    struct Placement: Codable {
        let page: String
        var rect: CGRect
        let received: Int64
        var scale: CGFloat?
        var focus: CGPoint?
    }
    let inbox: URL
    let store: URL
    let files = FileManager.default
    var page: String?
    var timer: Timer?
    var placements = [String:Placement]()
    var cards = [String:PhotoPanel]()
    private var suspended = false
    var lastError: String?
    private let serial = DispatchQueue(label: "local.zhixu.photos", qos: .utility)
    private var scanning = false
    init(root: URL, size: CGSize) {
        inbox = root.appendingPathComponent(".workbench-inbox")
        store = root.appendingPathComponent(".workbench-open")
        super.init(frame: CGRect(origin: .zero, size: size))
        autoresizingMask = [.width, .height]
        do {
            try files.createDirectory(at: store, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            guard try store.resourceValues(forKeys:[.isSymbolicLinkKey]).isSymbolicLink == false else { return }
            for file in try files.contentsOfDirectory(at: store, includingPropertiesForKeys: nil) where file.pathExtension == "json" {
                let name = file.deletingPathExtension().lastPathComponent
                if Self.validName(name), let data = try? Data(contentsOf: file),
                   let placement = try? JSONDecoder().decode(Placement.self, from: data) { placements[name] = placement }
            }
            NotificationCenter.default.addObserver(self, selector: #selector(displaysChanged),
                name: NSApplication.didChangeScreenParametersNotification, object: nil)
            timer = Timer.scheduledTimer(withTimeInterval: 0.55, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.poll() }
            }
        } catch { lastError = "照片目录不可用" }
    }
    required init?(coder: NSCoder) { fatalError() }
    nonisolated static func validName(_ name: String) -> Bool {
        name.range(of: #"^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jpg$"#, options: .regularExpression) != nil
    }
    nonisolated static func read(_ file: URL) -> Capture? {
        guard let info = try? file.resourceValues(forKeys: [.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey]),
              info.isRegularFile == true, info.isSymbolicLink == false, (info.fileSize ?? Int.max) < 6*1024*1024,
              let bytes = try? Data(contentsOf: file), let item = try? JSONDecoder().decode(Capture.self, from: bytes),
              item.version == 1, validName(item.name), ["worktablet-" + item.name, "workglass-" + item.name].contains(item.id),
              item.type == "image/jpeg", item.data.count <= 4*1024*1024,
              item.data.starts(with: [255,216]), item.data.suffix(2) == Data([255,217]),
              let source = CGImageSourceCreateWithData(item.data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString:Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int, let height = props[kCGImagePropertyPixelHeight] as? Int,
              (1...8192).contains(width), (1...8192).contains(height),
              CGImageSourceCreateImageAtIndex(source, 0, nil) != nil else { return nil }
        return item
    }
    func poll() {
        guard !scanning, let page else { return }
        scanning = true
        let directory = inbox
        serial.async { [weak self] in
            var records = [(URL,Capture)]()
            if (try? directory.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false,
               let entries = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
                for url in entries.sorted(by: { $0.lastPathComponent < $1.lastPathComponent })
                where url.lastPathComponent.range(of: #"^photo-\d{13}-[a-f0-9-]{36}\.json$"#, options:.regularExpression) != nil {
                    if let capture = Self.read(url) { records.append((url,capture)) }
                    if records.count >= 4 { break }
                }
            }
            DispatchQueue.main.async { [weak self, records] in
                guard let self else { return }
                self.scanning = false
                for (url, item) in records { self.accept(item, from: url, on: page) }
            }
        }
    }
    func select(_ next: String) {
        guard page != next else { return }
        page = next
        for panel in cards.values { panel.retire() }
        cards.removeAll()
        for (name,value) in placements.sorted(by: { $0.value.received < $1.value.received })
            where value.page == next || value.page.isEmpty { show(name) }
        poll()
    }
    func persist(_ name: String, _ value: Placement) throws {
        let metadata = store.appendingPathComponent(name + ".json")
        try JSONEncoder().encode(value).write(to: metadata, options: .atomic)
        placements[name] = value
    }
    func accept(_ item: Capture, from url: URL, on target: String) {
        do {
            let name = item.name
            let isNew = placements[name] == nil
            if isNew {
                let image = store.appendingPathComponent(name)
                try item.data.write(to: image, options: .atomic)
                try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: image.path)
                let count = placements.values.filter { $0.page == target }.count
                let offset = CGFloat(count % 8) * 26
                let width = min(464, bounds.width * 0.55, (bounds.height - 144) * 4/3)
                let rect = CGRect(x: bounds.width-width-26-offset, y: 94+offset, width: width, height: width*0.75+56)
                try persist(name, Placement(page: target, rect: rect, received: item.receivedAt))
            }
            if placements[name]?.page == page || placements[name]?.page == "" { show(name, animate: isNew) }
            try files.removeItem(at: url)
        } catch { lastError = "照片暂未存好，保留接收副本" }
    }
    // Keep the existing top-left coordinates relative to the editor, including
    // negative offsets for panels moved outside it. Old saved images need no migration.
    func show(_ name: String, animate: Bool = false) {
        guard cards[name] == nil, let placement = placements[name], let owner = window,
              let image = NSImage(contentsOf: store.appendingPathComponent(name)) else { return }
        let frame = owner.convertToScreen(convert(placement.rect, to: nil))
        let panel = PhotoPanel(image: image, frame: frame)
        let date = Date(timeIntervalSince1970:TimeInterval(placement.received)/1000)
        panel.sourceName = "眼镜照片 · " + date.formatted(date:.abbreviated,time:.standard)
        onOpen?(panel)
        panel.pendingEntrance = animate
        panel.card.restoreView(scale: placement.scale ?? 1, focus: placement.focus ?? CGPoint(x:0.5,y:0.5))
        panel.card.onClose = { [weak self] in self?.dismiss(name) }
        panel.card.onSave = { [weak self, weak panel] rect in
            guard let self, let panel, let owner = self.window, var p = self.placements[name] else { return }
            p.rect = self.convert(owner.convertFromScreen(rect), from: nil)
            p.scale = panel.card.scale
            p.focus = panel.card.focus
            try? self.persist(name,p)
        }
        cards[name] = panel
        present(panel)
    }
    private func present(_ panel: PhotoPanel) {
        guard !suspended, let owner = window, NSApp.isActive, owner.isVisible, !owner.isMiniaturized else { return }
        panel.fitDisplay()
        panel.playEntranceIfNeeded()
        if panel.parent == nil { owner.addChildWindow(panel, ordered: .above) }
        panel.orderFront(nil)
    }
    func hidePanels() {
        suspended = true
        for panel in cards.values { panel.finishEntrance(); panel.orderOut(nil) }
    }
    func showPanels() {
        suspended = false
        for name in cards.keys.sorted(by: { (placements[$0]?.received ?? 0) < (placements[$1]?.received ?? 0) }) {
            if let panel = cards[name] { present(panel) }
        }
    }
    @objc private func displaysChanged() {
        for panel in cards.values { panel.fitDisplay() }
    }
    // Only move registered workbench copies, including those on inactive pages.
    // Incoming captures and original recordings live outside this directory.
    private var cleared = [String:(URL,[String:Placement])]()
    private func moveCopies(_ names: [String], from source: URL, to target: URL) throws {
        var moved = [(URL,URL)]()
        do {
            for name in names where Self.validName(name) {
                for leaf in [name, name + ".json"] {
                    let path = source.appendingPathComponent(leaf)
                    let destination = target.appendingPathComponent(leaf)
                    guard files.fileExists(atPath:path.path) else { continue }
                    try files.moveItem(at:path, to:destination)
                    moved.append((path,destination))
                }
            }
        } catch {
            for (path,destination) in moved.reversed() { try? files.moveItem(at:destination, to:path) }
            throw error
        }
    }
    func clearPhotos(token: String, undo: Bool) throws -> Int {
        if undo {
            guard let (directory,previous) = cleared[token] else { return 0 }
            try moveCopies(Array(previous.keys), from:directory, to:store)
            cleared.removeValue(forKey:token)
            try? files.removeItem(at:directory)
            for (name,value) in previous {
                placements[name] = value
                if value.page == page || value.page.isEmpty { show(name) }
            }
            return previous.count
        }
        guard !placements.isEmpty else { return 0 }
        let directory = store.appendingPathComponent("知序照片-" + UUID().uuidString)
        try files.createDirectory(at:directory, withIntermediateDirectories:false, attributes:[.posixPermissions:0o700])
        try moveCopies(Array(placements.keys), from:store, to:directory)
        let count = placements.count
        cleared[token] = (directory,placements)
        placements.removeAll()
        for panel in cards.values { panel.retire() }
        cards.removeAll()
        DispatchQueue.main.asyncAfter(deadline:.now()+30) { [weak self] in
            guard let self, let (path,_) = self.cleared.removeValue(forKey:token) else { return }
            try? self.files.trashItem(at:path, resultingItemURL:nil)
        }
        return count
    }
    func dismiss(_ name: String) {
        guard let panel = cards[name] else { return }
        do { try files.removeItem(at: store.appendingPathComponent(name + ".json")) }
        catch { NSSound.beep(); return }
        placements.removeValue(forKey: name)
        cards.removeValue(forKey: name)
        panel.retire()
        try? files.removeItem(at: store.appendingPathComponent(name))
    }
}

@MainActor
final class PhotoPanel: NSPanel, NSWindowDelegate {
    let card: PhotoCard
    var sourceName = "眼镜照片"
    var imageRect: CGRect { convertToScreen(card.photo.convert(card.photo.bounds,to:nil)) }
    var viewportRect: CGRect { convertToScreen(card.viewport.convert(card.viewport.bounds,to:nil)) }
    var pendingEntrance = false
    private static let entranceKey = "zhixu.photo.entrance"
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    init(image: NSImage, frame: CGRect) {
        card = PhotoCard(image: image, frame: CGRect(origin: .zero, size: frame.size))
        super.init(contentRect: frame, styleMask: [.borderless,.resizable], backing: .buffered, defer: false)
        minSize = NSSize(width: 220, height: 160)
        isReleasedWhenClosed = false
        animationBehavior = .none
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isFloatingPanel = true
        level = .normal
        hidesOnDeactivate = true
        collectionBehavior = [.fullScreenAuxiliary]
        contentView = card
        delegate = self
    }
    // Animate only the visible layer. The actual window and the image zoom
    // stay at their final values, even if the user grabs the panel immediately.
    func playEntranceIfNeeded() {
        guard pendingEntrance else { return }
        pendingEntrance = false
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion, let layer = card.layer else { return }
        card.layoutSubtreeIfNeeded()
        let group = CAAnimationGroup()
        group.duration = 0.26
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.toValue = 1
        fade.duration = 0.15
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        let pop = CAKeyframeAnimation(keyPath: "transform")
        let dx = (0.5 - layer.anchorPoint.x) * layer.bounds.width
        let dy = (0.5 - layer.anchorPoint.y) * layer.bounds.height
        func centered(_ scale: CGFloat) -> NSValue {
            var transform = CATransform3DMakeScale(scale,scale,1)
            transform.m41 = dx * (1-scale)
            transform.m42 = dy * (1-scale)
            return NSValue(caTransform3D: transform)
        }
        pop.values = [centered(0.91), centered(1), centered(0.994), centered(1)]
        pop.keyTimes = [0, 0.62, 0.8, 1]
        pop.duration = group.duration
        pop.timingFunctions = [CAMediaTimingFunction(controlPoints:0.18,0.78,0.35,1),
                               CAMediaTimingFunction(name:.easeInEaseOut), CAMediaTimingFunction(name:.easeInEaseOut)]
        group.animations = [fade,pop]
        layer.add(group, forKey:Self.entranceKey)
    }
    func finishEntrance() { card.layer?.removeAnimation(forKey:Self.entranceKey) }
    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown && event.keyCode == 53 && card.armed { card.armed = false; return }
        switch event.type {
        case .leftMouseDown, .magnify, .scrollWheel, .keyDown: finishEntrance()
        default: break
        }
        super.sendEvent(event)
    }
    override func performClose(_ sender: Any?) { card.closePhoto() }
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection([.command,.control,.option]) == .command {
            switch event.charactersIgnoringModifiers {
            case "+", "=": card.zoom(1); return true
            case "-": card.zoom(-1); return true
            case "0": card.zoom(0); return true
            default: break
            }
        }
        return super.performKeyEquivalent(with:event)
    }
    func retire() {
        finishEntrance()
        card.flushView()
        delegate = nil
        parent?.removeChildWindow(self)
        orderOut(nil)
        close()
    }
    // Use the display with the largest intersection, including displays left of the main screen.
    func visibleArea(for rect: CGRect) -> CGRect {
        func area(_ display: NSScreen) -> CGFloat {
            let overlap = display.visibleFrame.intersection(rect)
            return overlap.isNull ? 0 : overlap.width * overlap.height
        }
        if let display = NSScreen.screens.max(by: {area($0) < area($1)}), area(display) > 0 {
            return display.visibleFrame
        }
        return (parent?.screen ?? NSScreen.main)?.visibleFrame ?? rect
    }
    func fitDisplay() {
        let area = visibleArea(for: frame)
        let w = min(max(frame.width,minSize.width), area.width)
        let h = min(max(frame.height,minSize.height), area.height)
        let rect = CGRect(x:max(area.minX,min(frame.minX,area.maxX-w)),
                          y:max(area.minY,min(frame.minY,area.maxY-h)),width:w,height:h)
        if frame != rect { setFrame(rect,display:true) }
    }
    func windowDidEndLiveResize(_ notification: Notification) {
        card.origin = nil
        card.onSave?(frame)
    }
}

@MainActor
private final class PhotoViewport: NSView {
    override var isFlipped: Bool { true }
}

@MainActor
final class PhotoCard: NSView {
    override var isFlipped: Bool { true }
    var onClose: (() -> Void)?
    var onSave: ((CGRect) -> Void)?
    let photo = NSImageView()
    fileprivate let viewport = PhotoViewport()
    let question = NSButton()
    let boxButton = NSButton()
    var onBox: (() -> Void)?
    var boxing = false {
        didSet {
            armed = false
            boxButton.contentTintColor = boxing ? NSColor(srgbRed:0.03,green:0.62,blue:0.45,alpha:1) : .secondaryLabelColor
            boxButton.layer?.backgroundColor = boxing ? NSColor(srgbRed:0.89,green:0.97,blue:0.93,alpha:1).cgColor : nil
            boxButton.toolTip = boxing ? "退出框选" : "框选复制，可拖入 Note。⇧ 强制截图，⌥ 识别文字"
        }
    }
    var onQuestion: (() -> Void)?
    var onLookup: ((NSEvent) -> Void)?
    var armed = false {
        didSet { window?.invalidateCursorRects(for:self) }
    }
    var questioning = false {
        didSet {
            armed = false
            question.contentTintColor = questioning ? NSColor(srgbRed:0.03,green:0.62,blue:0.45,alpha:1) : .secondaryLabelColor
            question.layer?.backgroundColor = questioning ? NSColor(srgbRed:0.89,green:0.97,blue:0.93,alpha:1).cgColor : nil
            question.toolTip = questioning ? "结束问答，发送选区给豆包识别" : "开始问答，结束时交给豆包识别"
            question.setAccessibilityLabel(question.toolTip!)
        }
    }
    let smaller = NSButton(), fit = NSButton(), larger = NSButton()
    private(set) var scale: CGFloat = 1
    private(set) var focus = CGPoint(x:0.5,y:0.5)
    private var pan: (point: CGPoint, start: CGPoint)?
    private var pendingSave: Timer?
    let closeButton = NSButton()
    let expand = NSButton()
    let grip = NSImageView()
    var origin: CGRect?
    var drag: (point: CGPoint, rect: CGRect, edge: Edge)?
    init(image: NSImage, frame: CGRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.white.cgColor
        layer?.cornerRadius = 14
        layer?.borderWidth = 1
        layer?.borderColor = NSColor(white: 0.89, alpha: 1).cgColor
        layer?.masksToBounds = true
        for (button,symbol,label,action) in [
            (boxButton,"rectangle.dashed","框选",#selector(toggleBox)),
            (question,"questionmark.bubble","开始问答，结束时交给豆包识别",#selector(toggleQuestion)),
            (smaller,"minus","缩小照片",#selector(zoomOut)), (larger,"plus","放大照片",#selector(zoomIn)),
            (closeButton,"xmark","关闭这张照片",#selector(closePhoto)),
            (expand,"arrow.up.left.and.arrow.down.right","放大或还原窗口",#selector(toggleSize))] {
            button.title = ""; button.isBordered = false
            button.image = NSImage(systemSymbolName:symbol,accessibilityDescription:label)
            button.contentTintColor = NSColor(white:0.32,alpha:1)
            button.toolTip = label; button.setAccessibilityLabel(label)
            button.target = self; button.action = action
        }
        fit.isBordered = false
        fit.font = .monospacedDigitSystemFont(ofSize:11, weight:.medium)
        fit.toolTip = "适应窗口"; fit.setAccessibilityLabel("适应窗口")
        fit.target = self; fit.action = #selector(zoomFit)
        viewport.clipsToBounds = true
        viewport.addSubview(photo)
        photo.image = image
        photo.imageScaling = .scaleProportionallyUpOrDown
        photo.setAccessibilityLabel("眼镜收到的照片")
        grip.image = NSImage(systemSymbolName:"line.diagonal", accessibilityDescription:"拖动调整大小")
        grip.contentTintColor = NSColor(white:0.67,alpha:1)
        question.wantsLayer = true
        question.layer?.cornerRadius = 13
        boxButton.wantsLayer = true
        boxButton.layer?.cornerRadius = 13
        for v in [boxButton,question,smaller,fit,larger,expand,closeButton,viewport,grip] as [NSView] { addSubview(v) }
        needsLayout = true
    }
    required init?(coder: NSCoder) { fatalError() }
    override func layout() {
        super.layout()
        let w = bounds.width, h = bounds.height
        boxButton.frame = CGRect(x:8,y:9,width:26,height:26)
        question.frame = CGRect(x:36,y:9,width:26,height:26)
        smaller.frame = CGRect(x:w-183,y:8,width:27,height:28)
        fit.frame = CGRect(x:w-156,y:8,width:46,height:28)
        larger.frame = CGRect(x:w-110,y:8,width:27,height:28)
        expand.frame = CGRect(x:w-75,y:8,width:28,height:28)
        closeButton.frame = CGRect(x:w-44,y:8,width:28,height:28)
        if w < 249 {
            let step = (w-69)/5
            for (i,button) in [smaller,fit,larger,expand,closeButton].enumerated() {
                button.frame = CGRect(x:63+CGFloat(i)*step,y:8,width:step,height:28)
            }
        }
        viewport.frame = CGRect(x:10,y:43,width:w-20,height:h-57)
        positionPhoto()
        grip.frame = CGRect(x:w-16,y:h-16,width:11,height:11)
    }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        let local = convert(point,from:superview)
        if handles.contains(where: { $0.0.contains(local) }) { return self }
        return hit is NSButton ? hit : self
    }
    @objc func closePhoto() { onClose?() }
    @objc private func toggleQuestion() { onQuestion?() }
    @objc private func toggleBox() { onBox?() }
    @objc private func zoomOut() { zoom(-1) }
    @objc private func zoomIn() { zoom(1) }
    @objc private func zoomFit() { zoom(0) }
    private var canPan: Bool {
        photo.frame.width > viewport.bounds.width + 0.5 || photo.frame.height > viewport.bounds.height + 0.5
    }
    private func imageSize(at factor: CGFloat) -> CGSize {
        guard let size = photo.image?.size, size.width > 0, size.height > 0 else { return .zero }
        let ratio = min(viewport.bounds.width / size.width, viewport.bounds.height / size.height) * factor
        return CGSize(width:size.width * ratio,height:size.height * ratio)
    }
    // Store the centre as a fraction of the source, so resizing a panel
    // or returning to a tab preserves the part of the photo being read.
    private func positionPhoto() {
        let size = imageSize(at:scale), box = viewport.bounds
        guard size.width > 0, size.height > 0 else { return }
        func limited(_ value: CGFloat,_ visible: CGFloat,_ total: CGFloat) -> CGFloat {
            let inset = min(0.5,visible / (2 * total))
            return min(1-inset,max(inset,value))
        }
        focus.x = limited(focus.x,box.width,size.width)
        focus.y = limited(focus.y,box.height,size.height)
        photo.frame = CGRect(x:box.midX-focus.x*size.width,y:box.midY-focus.y*size.height,
                             width:size.width,height:size.height)
        let percent = "\(Int((scale*100).rounded()))%"
        if fit.title != percent {
            fit.title = percent
            fit.setAccessibilityLabel("缩放比例 " + percent + "，点击适应窗口")
        }
        smaller.isEnabled = scale > 0.5
        larger.isEnabled = scale < 5
    }
    func restoreView(scale: CGFloat, focus: CGPoint) {
        self.scale = min(5,max(0.5,scale))
        self.focus = focus
        needsLayout = true
        layoutSubtreeIfNeeded()
    }
    func zoom(_ direction: Int) {
        setZoom(direction == 0 ? 1 : scale * (direction > 0 ? 1.25 : 0.8))
        flushView()
    }
    func setZoom(_ value: CGFloat, around point: CGPoint? = nil) {
        layoutSubtreeIfNeeded()
        let old = photo.frame
        let next = min(5,max(0.5,value))
        let size = imageSize(at:next)
        guard size.width > 0, size.height > 0, old.width > 0, old.height > 0 else { return }
        if let point, viewport.frame.contains(point) {
            let anchor = viewport.convert(point,from:self)
            focus.x = (anchor.x-old.minX)/old.width + (viewport.bounds.midX-anchor.x)/size.width
            focus.y = (anchor.y-old.minY)/old.height + (viewport.bounds.midY-anchor.y)/size.height
        }
        scale = next
        positionPhoto()
        window?.invalidateCursorRects(for:self)
        scheduleSave()
    }
    private func scrollPhoto(from start: CGPoint, dx: CGFloat, dy: CGFloat) {
        guard canPan else { return }
        focus = CGPoint(x:start.x-dx/photo.frame.width,y:start.y-dy/photo.frame.height)
        positionPhoto()
        scheduleSave()
    }
    private func scheduleSave() {
        pendingSave?.invalidate()
        pendingSave = Timer.scheduledTimer(withTimeInterval:0.25,repeats:false) { [weak self] _ in
            MainActor.assumeIsolated { self?.flushView() }
        }
    }
    func flushView() {
        guard let pendingSave else { return }
        pendingSave.invalidate()
        self.pendingSave = nil
        if let window { onSave?(window.frame) }
    }
    override func magnify(with event: NSEvent) {
        setZoom(scale * (1 + event.magnification),around:convert(event.locationInWindow,from:nil))
    }
    override func scrollWheel(with event: NSEvent) {
        let step: CGFloat = event.hasPreciseScrollingDeltas ? 1 : 12
        if !event.modifierFlags.isDisjoint(with:[.control,.command]) {
            setZoom(scale * exp(event.scrollingDeltaY * step * 0.008),around:convert(event.locationInWindow,from:nil))
        } else {
            scrollPhoto(from:focus,dx:event.scrollingDeltaX * step,dy:event.scrollingDeltaY * step)
        }
    }
    @objc func toggleSize() {
        guard let panel = window as? PhotoPanel else { return }
        if let previous = origin { panel.setFrame(previous, display: true); origin = nil }
        else {
            origin = panel.frame
            panel.setFrame(panel.visibleArea(for: panel.frame).insetBy(dx:16,dy:16), display: true)
        }
        panel.fitDisplay()
        panel.orderFront(nil)
        onSave?(panel.frame)
    }

    struct Edge: OptionSet {
        let rawValue: Int
        static let left = Edge(rawValue:1), right = Edge(rawValue:2)
        static let top = Edge(rawValue:4), bottom = Edge(rawValue:8)
        var cursor: NSCursor {
            if #available(macOS 15, *) {
                let position: NSCursor.FrameResizePosition
                switch self {
                case [.left,.top]: position = .topLeft
                case [.right,.top]: position = .topRight
                case [.left,.bottom]: position = .bottomLeft
                case [.right,.bottom]: position = .bottomRight
                case .left: position = .left
                case .right: position = .right
                case .top: position = .top
                default: position = .bottom
                }
                return .frameResize(position:position,directions:.all)
            }
            return isDisjoint(with:[.left,.right]) ? .resizeUpDown : .resizeLeftRight
        }
    }
    // Use the same regions for the resize cursors and mouse handling.
    var handles: [(CGRect,Edge)] {
        let w = bounds.width, h = bounds.height, inset: CGFloat = 7, corner: CGFloat = 16
        return [
            (CGRect(x:0,y:0,width:corner,height:corner),[.top,.left]),
            (CGRect(x:w-corner,y:0,width:corner,height:corner),[.top,.right]),
            (CGRect(x:0,y:h-corner,width:corner,height:corner),[.bottom,.left]),
            (CGRect(x:w-corner,y:h-corner,width:corner,height:corner),[.bottom,.right]),
            (CGRect(x:corner,y:0,width:w-2*corner,height:inset),.top),
            (CGRect(x:corner,y:h-inset,width:w-2*corner,height:inset),.bottom),
            (CGRect(x:0,y:corner,width:inset,height:h-2*corner),.left),
            (CGRect(x:w-inset,y:corner,width:inset,height:h-2*corner),.right)
        ]
    }
    override func resetCursorRects() {
        super.resetCursorRects()
        if questioning || boxing || armed { addCursorRect(viewport.frame,cursor:.crosshair) }
        else if canPan { addCursorRect(viewport.frame,cursor:.openHand) }
        for (rect, edge) in handles { addCursorRect(rect,cursor:edge.cursor) }
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        guard let panel = window as? PhotoPanel else { return }
        panel.makeKeyAndOrderFront(nil)
        let local = convert(event.locationInWindow,from:nil)
        let edge = handles.first(where: { $0.0.contains(local) })?.1 ?? []
        if edge.isEmpty && viewport.frame.contains(local) && (armed || event.modifierFlags.contains(.option)), let onLookup {
            armed = false
            onLookup(event)
            return
        }
        if event.clickCount == 2 && edge.isEmpty { toggleSize(); return }
        if edge.isEmpty && canPan && viewport.frame.contains(local) {
            pan = (local,focus)
            NSCursor.closedHand.set()
            return
        }
        drag = (panel.convertPoint(toScreen:event.locationInWindow), panel.frame, edge)
    }
    override func mouseDragged(with event: NSEvent) {
        if let pan {
            let point = convert(event.locationInWindow,from:nil)
            scrollPhoto(from:pan.start,dx:point.x-pan.point.x,dy:point.y-pan.point.y)
            return
        }
        guard let panel = window as? PhotoPanel, let drag else { return }
        let p = panel.convertPoint(toScreen:event.locationInWindow)
        let dx = p.x-drag.point.x, dy = p.y-drag.point.y
        let initial = drag.rect, edge = drag.edge
        var rect = initial
        if edge.isEmpty { rect = initial.offsetBy(dx:dx,dy:dy) }
        if edge.contains(.left) {
            rect.size.width = max(panel.minSize.width,initial.width-dx)
            rect.origin.x = initial.maxX-rect.width
        }
        if edge.contains(.right) { rect.size.width = max(panel.minSize.width,initial.width+dx) }
        if edge.contains(.bottom) {
            rect.size.height = max(panel.minSize.height,initial.height-dy)
            rect.origin.y = initial.maxY-rect.height
        }
        if edge.contains(.top) { rect.size.height = max(panel.minSize.height,initial.height+dy) }
        origin = nil
        panel.setFrame(rect,display:true)
    }
    override func mouseUp(with event: NSEvent) {
        if pan != nil {
            pan = nil
            NSCursor.openHand.set()
            flushView()
            return
        }
        guard let panel = window as? PhotoPanel, drag != nil else { return }
        drag = nil
        panel.fitDisplay()
        panel.invalidateCursorRects(for:self)
        onSave?(panel.frame)
    }
}
