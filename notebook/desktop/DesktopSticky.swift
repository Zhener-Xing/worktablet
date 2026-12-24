import AppKit
import WebKit

/// The web page owns the documents and the save queue. Only presentation and
/// screen placement live in AppKit so the drag can cross the WebKit boundary.
@MainActor
final class DesktopStickies {
    private weak var owner: NSWindow?
    private var world: WKContentWorld = .page
    private weak var web: WKWebView?
    private(set) var panels: [String: StickyPanel] = [:]
    private var visible = true
    private var catalog = false
    private var suspended = false
    private var defaults: UserDefaults
    private let placementKey = "zhixu.sticky.desktop.v1"

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    func connect(owner: NSWindow, web: WKWebView, world: WKContentWorld) {
        self.world = world
        self.owner = owner
        self.web = web
    }

    private var content: NSRect {
        guard let owner, let web else { return .zero }
        return owner.convertToScreen(web.convert(web.bounds, to: nil))
    }

    // Keep screen coordinates local to this Mac. Existing cloud positions are
    // offsets from the upper-left of the document and may now be negative.
    private var placements: [String: [Double]] {
        get { defaults.dictionary(forKey: placementKey) as? [String: [Double]] ?? [:] }
        set { defaults.set(newValue, forKey: placementKey) }
    }

    func receive(_ body: [String: Any]) {
        if let value = body["visible"] as? Bool { visible = value }
        if let value = body["catalog"] as? Bool { catalog = value }
        guard let notes = body["notes"] as? [[String: Any]] else { layout(); return }
        let ids = Set(notes.compactMap { $0["id"] as? String })
        for id in Array(panels.keys) where !ids.contains(id) {
            panels.removeValue(forKey:id)?.close()
        }
        let stored = placements.filter { ids.contains($0.key) }
        if stored.count != placements.count { placements = stored }
        for note in notes {
            guard let id = note["id"] as? String, let pos = note["pos"] as? [String:Any],
                  let x = pos["x"] as? Double, let y = pos["y"] as? Double,
                  let z = pos["z"] as? Double, x.isFinite, y.isFinite, z.isFinite,
                  let color = pos["color"] as? String else { continue }
            let panel: StickyPanel
            if let existing = panels[id] {
                panel = existing
            } else {
                panel = StickyPanel(id:id, color:color)
                panels[id] = panel
                panel.onEvent = { [weak self, weak panel] action in
                    guard let self, let panel, self.panels[id] === panel else { return }
                    self.handle(action, panel:panel)
                }
                if let saved = stored[id], saved.count == 2 {
                    panel.desktopOrigin = NSPoint(x:saved[0], y:saved[1])
                }
            }
            panel.offset = NSPoint(x:x,y:y)
            panel.order = z
            panel.updateText(note["body"] as? String ?? "")
        }
        layout()
        if let id = body["focus"] as? String, let panel = panels[id], panel.isVisible {
            panel.makeKeyAndOrderFront(nil)
            panel.makeFirstResponder(panel.editor)
        }
    }

    private func handle(_ action: String, panel: StickyPanel) {
        var event: [String:Any] = ["id":panel.noteID, "action":action]
        switch action {
        case "move":
            let frame = Self.fit(panel.frame, fallback:owner?.screen)
            panel.setFrameOrigin(frame.origin)
            let area = content
            panel.offset = NSPoint(x:frame.minX-area.minX,y:area.maxY-frame.maxY)
            if area.contains(frame) {
                panel.desktopOrigin = nil
                placements.removeValue(forKey:panel.noteID)
            } else {
                panel.desktopOrigin = frame.origin
                placements[panel.noteID] = [frame.minX,frame.minY]
            }
            event["x"] = panel.offset.x
            event["y"] = panel.offset.y
            layout()
        case "edit": event["text"] = panel.editor.string
        case "front":
            let highest = panels.values.map(\.order).max() ?? 0
            guard panel.order < highest else { return }
            panel.order = highest + 1
        case "delete": break
        default: return
        }
        web?.callAsyncJavaScript("return window.desktopStickyEvent(event)", arguments:["event":event], in:nil, in:world, completionHandler:nil)
    }

    static func fit(_ frame: NSRect, fallback: NSScreen?) -> NSRect {
        let screens = NSScreen.screens
        func overlap(_ screen:NSScreen) -> CGFloat {
            let area = screen.frame.intersection(frame)
            return area.isNull ? 0 : area.width * area.height
        }
        let best = screens.filter { overlap($0)>0 }.max { overlap($0)<overlap($1) }
        guard let area = (best ?? fallback ?? screens.first)?.visibleFrame else { return frame }
        var result = frame
        result.origin.x = max(area.minX, min(frame.minX,area.maxX-frame.width))
        result.origin.y = max(area.minY, min(frame.minY,area.maxY-frame.height))
        return result
    }

    func suspend(_ value:Bool) {
        suspended = value
        layout()
    }
    func layout() {
        guard let owner, let web else { return }
        let area = content
        let showInside = !catalog && !web.isHidden && owner.isVisible && !owner.isMiniaturized && NSApp.isActive
        for panel in panels.values.sorted(by: { $0.order < $1.order }) where !panel.dragging {
            guard visible && !suspended && (panel.desktopOrigin != nil || showInside) else {
                if panel.isVisible { panel.orderOut(nil) }
                continue
            }
            var frame = panel.frame
            frame.origin = panel.desktopOrigin ?? NSPoint(
                x: area.minX + min(max(0,panel.offset.x),max(0,area.width-frame.width)),
                y: area.maxY - frame.height - min(max(0,panel.offset.y),max(0,area.height-frame.height)))
            let fit = Self.fit(frame,fallback:owner.screen)
            if panel.frame.origin != fit.origin { panel.setFrameOrigin(fit.origin) }
            if !panel.isVisible { panel.orderFront(nil) }
        }
    }
}

private final class StickyHandle: NSView {
    override func resetCursorRects() { addCursorRect(bounds, cursor:.openHand) }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event:NSEvent) {
        guard let panel = window as? StickyPanel else { return }
        panel.beginDrag(at:event.locationInWindow)
    }
    override func mouseDragged(with event:NSEvent) {
        guard let panel = window as? StickyPanel else { return }
        panel.drag(to:panel.convertPoint(toScreen:event.locationInWindow))
    }
    override func mouseUp(with event:NSEvent) { (window as? StickyPanel)?.endDrag() }
    override func draw(_ dirtyRect:NSRect) {
        NSColor(srgbRed:0.35,green:0.27,blue:0.12,alpha:0.23).setFill()
        NSBezierPath(roundedRect:NSRect(x:11,y:bounds.midY-2.5,width:32,height:5),xRadius:2.5,yRadius:2.5).fill()
    }
}

@MainActor
final class StickyPanel: NSPanel, NSTextViewDelegate {
    let noteID: String
    let editor = NSTextView()
    var onEvent: ((String) -> Void)?
    var offset = NSPoint.zero
    var desktopOrigin: NSPoint?
    var order: Double = 0
    private var anchor: NSPoint?
    private var start: NSPoint?
    var dragging:Bool { anchor != nil }
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    init(id:String, color:String) {
        noteID = id
        let rect = NSRect(x:0,y:0,width:210,height:180)
        super.init(contentRect:rect,styleMask:[.borderless],backing:.buffered,defer:false)
        title = "便签"
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        hidesOnDeactivate = false
        isFloatingPanel = true
        level = .floating
        collectionBehavior = [.fullScreenAuxiliary]
        let rgb = UInt32(color.dropFirst(),radix:16) ?? 0xfff6bf
        let paper = NSView(frame:rect)
        paper.wantsLayer = true
        paper.layer?.backgroundColor = NSColor(srgbRed:CGFloat(rgb>>16)/255,green:CGFloat(rgb>>8 & 255)/255,
                                                blue:CGFloat(rgb & 255)/255,alpha:1).cgColor
        paper.layer?.cornerRadius = 9
        paper.layer?.borderWidth = 0.7
        paper.layer?.borderColor = NSColor.brown.withAlphaComponent(0.18).cgColor
        contentView = paper
        let handle = StickyHandle(frame:NSRect(x:0,y:150,width:180,height:30))
        handle.toolTip = "按住拖到桌面，拖回主窗口可重新附着"
        paper.addSubview(handle)
        let delete = NSButton(title:"×",target:self,action:#selector(confirmDelete))
        delete.isBordered = false
        delete.frame = NSRect(x:180,y:151,width:26,height:26)
        delete.font = .systemFont(ofSize:17)
        delete.contentTintColor = NSColor.brown
        delete.toolTip = "删除便签"
        delete.setAccessibilityLabel("删除便签")
        paper.addSubview(delete)

        let scroll = NSScrollView(frame:NSRect(x:7,y:9,width:196,height:141))
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        editor.frame = NSRect(origin:.zero,size:scroll.contentSize)
        editor.minSize = scroll.contentSize
        editor.maxSize = NSSize(width:scroll.contentSize.width,height:CGFloat.greatestFiniteMagnitude)
        editor.isVerticallyResizable = true
        editor.isHorizontallyResizable = false
        editor.autoresizingMask = [.width]
        editor.textContainer?.widthTracksTextView = true
        editor.textContainer?.containerSize = NSSize(width:scroll.contentSize.width,height:CGFloat.greatestFiniteMagnitude)
        editor.drawsBackground = false
        editor.isRichText = false
        editor.allowsUndo = true
        editor.font = .systemFont(ofSize:15)
        editor.textColor = NSColor(srgbRed:0.25,green:0.20,blue:0.13,alpha:1)
        editor.insertionPointColor = editor.textColor!
        editor.setAccessibilityLabel("便签正文")
        editor.delegate = self
        scroll.documentView = editor
        paper.addSubview(scroll)
        initialFirstResponder = editor
    }

    func updateText(_ text:String) {
        guard editor.string != text, !editor.hasMarkedText() else { return }
        editor.string = text
        editor.undoManager?.removeAllActions(withTarget:editor)
    }
    func textDidChange(_ notification:Notification) {
        if !editor.hasMarkedText() { onEvent?("edit") }
    }
    override func becomeKey() {
        super.becomeKey()
        onEvent?("front")
    }
    func beginDrag(at point:NSPoint) {
        makeKeyAndOrderFront(nil)
        anchor = point
        start = frame.origin
        NSCursor.closedHand.push()
    }
    func drag(to point:NSPoint) {
        guard let anchor else { return }
        setFrameOrigin(NSPoint(x:point.x-anchor.x,y:point.y-anchor.y))
    }
    func endDrag() {
        guard dragging else { return }
        anchor = nil
        NSCursor.pop()
        if frame.origin != start { onEvent?("move") }
        start = nil
    }
    @objc private func confirmDelete() {
        let alert = NSAlert()
        alert.messageText = "删除这张便签？"
        alert.informativeText = "便签会从云端删除，无法撤销。"
        alert.addButton(withTitle:"取消")
        alert.addButton(withTitle:"删除").hasDestructiveAction = true
        alert.beginSheetModal(for:self) { [weak self] response in
            if response == .alertSecondButtonReturn { self?.onEvent?("delete") }
        }
    }
}
