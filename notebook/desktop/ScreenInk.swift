import AppKit

/// One continuous path in AppKit screen points, drawn above all document windows.
/// Ink panels never receive clicks. Only events delivered to this application are read.
@MainActor
final class ScreenInk {
    // Behind the workbench, let a stroke begin on the blank desktop between files.
    // Never cover the menu bar, Dock or document controls with an input window.
    private final class Paper: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }
    private final class PaperView: NSView {
        override func resetCursorRects() { addCursorRect(visibleRect,cursor:.crosshair) }
        override func acceptsFirstMouse(for event:NSEvent?) -> Bool { true }
    }
    private final class Surface: NSView {
        weak var ink: ScreenInk?
        override func draw(_ dirtyRect: NSRect) {
            guard let ink, let window else { return }
            NSColor.clear.setFill()
            dirtyRect.fill(using:.copy)
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            let offset = window.convertPoint(toScreen:.zero)
            let transform = NSAffineTransform()
            transform.translateX(by:-offset.x,yBy:-offset.y)
            transform.concat()
            NSColor(srgbRed:0,green:0.55,blue:0.44,alpha:1).setStroke()
            let screenDirty = dirtyRect.offsetBy(dx:offset.x,dy:offset.y).insetBy(dx:-3,dy:-3)
            for line in ink.lines where line.path.bounds.insetBy(dx:-2,dy:-2).intersects(screenDirty) {
                line.path.stroke()
            }
            ink.draft?.path.stroke()
            ink.box?.draw()
        }
    }
    private final class Line {
        let id = UUID().uuidString
        var points: [CGPoint] = []
        let path = NSBezierPath()
        init(_ point: CGPoint) {
            path.lineWidth = 2.5
            path.lineCapStyle = .round
            path.lineJoinStyle = .round
            path.move(to:point)
            points.append(point)
        }
        func append(_ p:CGPoint) {
            guard let last = points.last, hypot(p.x-last.x,p.y-last.y) >= 1 else { return }
            path.line(to:p)
            points.append(p)
        }
    }

    private var lines: [Line] = []
    private var draft: Line?
    var box:BoxSelection? {
        didSet { box?.invalidate = { [weak self] rect in self?.redraw(rect) } }
    }
    private(set) var panels: [NSPanel] = []
    private var paper: [Paper] = []
    private var monitor: Any?
    // The WebView draws its own menus and modal dialogs over the document.
    weak var controlsWindow: NSWindow?
    var onStroke: ((String,[CGPoint]) -> Void)?
    var canStart: ((NSWindow, CGPoint) -> Bool)?
    var onEscape: (() -> Void)?
    var onUndo: (() -> Void)?
    var count: Int { lines.count }
    var lastPoints: [CGPoint] { (draft ?? lines.last)?.points ?? [] }
    func isPaper(_ window: NSWindow) -> Bool { window is Paper }

    func beginLookup(_ event:NSEvent, completion:@escaping ([CGPoint]) -> Void) {
        onEscape = { [weak self] in self?.stop() }
        onStroke = { _,points in completion(points) }
        resume(behind:nil)
        draft = Line(event.window!.convertPoint(toScreen:event.locationInWindow))
    }

    func resume(behind owner:NSWindow?) {
        guard monitor == nil else { return }
        for screen in NSScreen.screens {
            if let owner, owner.isVisible {
                let pad = Paper(contentRect:screen.visibleFrame,styleMask:[.borderless,.nonactivatingPanel],
                                backing:.buffered,defer:false)
                pad.isReleasedWhenClosed = false
                pad.hasShadow = false
                pad.isOpaque = false
                pad.backgroundColor = .clear
                pad.hidesOnDeactivate = true
                pad.animationBehavior = .none
                pad.collectionBehavior = [.fullScreenAuxiliary,.ignoresCycle,.transient]
                pad.contentView = PaperView(frame:NSRect(origin:.zero,size:screen.visibleFrame.size))
                pad.order(.below,relativeTo:owner.windowNumber)
                paper.append(pad)
            }
            let panel = NSPanel(contentRect:screen.frame,styleMask:[.borderless,.nonactivatingPanel],
                                backing:.buffered,defer:false)
            panel.isReleasedWhenClosed = false
            panel.hasShadow = false
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.ignoresMouseEvents = true
            panel.level = NSWindow.Level(rawValue:NSWindow.Level.floating.rawValue+1)
            panel.collectionBehavior = [.fullScreenAuxiliary,.ignoresCycle,.transient]
            panel.hidesOnDeactivate = true
            panel.animationBehavior = .none
            let surface = Surface(frame:NSRect(origin:.zero,size:screen.frame.size))
            surface.ink = self
            panel.contentView = surface
            panel.setFrame(screen.frame,display:true)
            panel.orderFront(nil)
            panels.append(panel)
        }
        monitor = NSEvent.addLocalMonitorForEvents(matching:[.leftMouseDown,.leftMouseDragged,.leftMouseUp,.keyDown]) { [weak self] event in
            let handled = MainActor.assumeIsolated { self?.consume(event) == true }
            return handled ? nil : event
        }
    }

    func suspend() {
        box?.endDrag()
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        draft = nil
        for panel in panels { panel.orderOut(nil); panel.close() }
        panels.removeAll()
        for pad in paper { pad.orderOut(nil); pad.close() }
        paper.removeAll()
    }
    func stop() {
        suspend()
        box = nil
        lines.removeAll()
    }
    private func redraw(_ bounds:CGRect) {
        let dirty = bounds.insetBy(dx:-4,dy:-4)
        for panel in panels where panel.frame.intersects(dirty) {
            panel.contentView?.setNeedsDisplay(panel.convertFromScreen(dirty))
        }
    }
    func undo() -> String? {
        guard let line = lines.popLast() else { return nil }
        redraw(line.path.bounds)
        return line.id
    }

    // Keep the original mouse-down even if later samples lie outside every WebView.
    private func consume(_ event:NSEvent) -> Bool {
        if let controlsWindow, event.window === controlsWindow,
           event.type == .leftMouseDown || event.type == .keyDown { return false }
        if event.type == .keyDown {
            if event.keyCode == 53 { onEscape?(); return true }
            if let box, event.modifierFlags.contains(.command), event.charactersIgnoringModifiers == "c", box.hasContent {
                box.copySelection()
                return true
            }
            if event.keyCode == 51, event.window is PhotoPanel, let onUndo {
                if !event.isARepeat { onUndo() }
                return true
            }
            return false
        }
        let p = event.window?.convertPoint(toScreen:event.locationInWindow) ?? event.locationInWindow
        let previous = draft?.points.last ?? p
        switch event.type {
        case .leftMouseDown:
            guard let window = event.window, window is Paper || canStart?(window,p) == true else { return false }
            if let box { box.down(p,flags:event.modifierFlags); return true }
            draft = Line(p)
        case .leftMouseDragged:
            if let box, box.tracking { box.update(p,final:false); return true }
            guard let draft else { return false }
            draft.append(p)
        case .leftMouseUp:
            if let box, box.tracking { box.update(p,final:true); return true }
            guard let line = draft else { return false }
            draft = nil
            line.append(p)
            if line.points.count > 1 {
                lines.append(line)
                onStroke?(line.id,line.points)
            }
            if canStart == nil { stop() }
        default: return false
        }
        redraw(CGRect(x:min(previous.x,p.x),y:min(previous.y,p.y),
                      width:abs(previous.x-p.x),height:abs(previous.y-p.y)))
        return true
    }
}
