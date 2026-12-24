import AppKit
import QuartzCore

/// Screen-space selection and its floating drag preview. Input stays with ScreenInk.
@MainActor
final class BoxSelection {
    private let clipboard:NSPasteboard
    private(set) var rect = CGRect.null
    enum Mode { case automatic, picture, text }
    private(set) var mode = Mode.automatic
    private(set) var parts:[QuestionSession.Mark] = []
    var hasContent:Bool { !parts.isEmpty }
    private var message = ""
    private var anchor: CGPoint?
    private var moving = false
    private(set) var dropping = false
    private var card: NSPanel?
    var tracking:Bool { anchor != nil }
    var onSelect: ((CGRect) -> Void)?
    var onReset: (() -> Void)?
    var onHover: ((CGPoint?) -> Void)?
    var onDrop: ((CGPoint) -> Void)?
    var invalidate: ((CGRect) -> Void)?
    init(clipboard:NSPasteboard) { self.clipboard = clipboard }

    private func refresh() {
        if !rect.isNull { invalidate?(rect.insetBy(dx:-200,dy:-38)) }
    }
    func reset() {
        onReset?()
        endDrag()
        refresh()
        rect = .null
        anchor = nil
        parts.removeAll()
        message = ""
    }
    func down(_ point:CGPoint,flags:NSEvent.ModifierFlags) {
        guard !dropping else { return }
        if hasContent && rect.insetBy(dx:-2,dy:-2).contains(point) {
            moving = true
        } else {
            reset()
            mode = flags.contains(.shift) ? .picture : flags.contains(.option) ? .text : .automatic
            rect = CGRect(origin:point,size:.zero)
        }
        anchor = point
    }
    func update(_ point:CGPoint, final:Bool) {
        guard let start = anchor else { return }
        if final { anchor = nil }
        if moving {
            if card == nil && hypot(point.x-start.x,point.y-start.y) < 3 {
                if final { moving = false; copySelection() }
                return
            }
            if card == nil { lift(at:point) }
            card?.setFrameOrigin(CGPoint(x:point.x+14,y:point.y-56))
            if final {
                dropping = true
                onDrop?(point)
            } else { onHover?(point) }
            return
        }
        refresh()
        rect = CGRect(x:min(start.x,point.x),y:min(start.y,point.y),
                      width:abs(start.x-point.x),height:abs(start.y-point.y))
        refresh()
        guard final else { return }
        guard rect.width >= 5, rect.height >= 5 else { reset(); return }
        message = "正在处理选区…"
        onSelect?(rect)
    }
    func failed(_ reason:String) {
        message = reason
        refresh()
    }
    // The editor stores inline images locally. Fit its existing image budget
    // without reducing the original PNG on the system pasteboard.
    static func noteImage(_ png:Data) -> String? {
        let limit = 1536 * 1024
        if png.count <= limit { return "data:image/png;base64,"+png.base64EncodedString() }
        guard let bitmap = NSBitmapImageRep(data:png) else { return nil }
        for quality in [0.9,0.75,0.55,0.35] {
            if let jpg = bitmap.representation(using:.jpeg,properties:[.compressionFactor:quality]),jpg.count <= limit {
                return "data:image/jpeg;base64,"+jpg.base64EncodedString()
            }
        }
        return nil
    }
    func received(_ marks:[QuestionSession.Mark]) {
        parts = marks
        if hasContent { copySelection() }
        else { failed("没有选中内容，请重新框选") }
    }
    func copySelection() {
        guard hasContent else { return }
        clipboard.clearContents()
        let images = parts.compactMap(\.png)
        let text = parts.map(\.text).filter { !$0.isEmpty }.joined(separator:"\n\n")
        let copied: Bool
        if images.isEmpty {
            copied = clipboard.setString(text,forType:.string)
        } else {
            let items = images.map { png in
                let item = NSPasteboardItem()
                item.setData(png,forType:.png)
                return item
            }
            if !text.isEmpty { items[0].setString(text,forType:.string) }
            copied = clipboard.writeObjects(items)
        }
        let label = images.isEmpty ? "已复制" : "已复制截图"
        message = (copied ? label+" · " : "")+"拖入编辑中的 Note"
        refresh()
    }
    func endDrag(failed:Bool = false) {
        moving = false
        dropping = false
        anchor = nil
        onHover?(nil)
        if let panel = card {
            card = nil
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.14
                panel.animator().alphaValue = 0
            } completionHandler: { panel.close() }
        }
        if failed { message = "请拖到编辑中的 Note 正文"; refresh() }
    }

    func draw() {
        guard !rect.isEmpty else { return }
        let green = NSColor(srgbRed:0.0,green:0.55,blue:0.44,alpha:1)
        let outline = NSBezierPath(roundedRect:rect,xRadius:3,yRadius:3)
        green.withAlphaComponent(0.055).setFill()
        outline.fill()
        green.setStroke()
        outline.lineWidth = 1.6
        outline.stroke()
        guard !message.isEmpty else { return }
        let label = NSAttributedString(string:message,attributes:[.font:NSFont.systemFont(ofSize:12,weight:.medium),.foregroundColor:NSColor.white])
        let width = ceil(label.size().width)+20
        let area = NSScreen.screens.first(where:{ $0.frame.contains(CGPoint(x:rect.minX,y:rect.maxY)) })?.visibleFrame ?? rect
        let x = max(area.minX+3,min(rect.minX,area.maxX-width-3))
        let y = rect.maxY+32 < area.maxY ? rect.maxY+6 : max(area.minY+3,rect.minY-30)
        green.setFill()
        NSBezierPath(roundedRect:CGRect(x:x,y:y,width:width,height:24),xRadius:7,yRadius:7).fill()
        label.draw(at:CGPoint(x:x+10,y:y+4))
    }
    private func lift(at point:CGPoint) {
        let panel = NSPanel(contentRect:CGRect(x:point.x+14,y:point.y-56,width:230,height:44),
                            styleMask:[.borderless,.nonactivatingPanel],backing:.buffered,defer:false)
        panel.isReleasedWhenClosed = false
        panel.level = NSWindow.Level(rawValue:NSWindow.Level.floating.rawValue+2)
        panel.ignoresMouseEvents = true
        panel.hasShadow = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.animationBehavior = .none
        panel.hidesOnDeactivate = true
        let root = panel.contentView!
        root.wantsLayer = true
        root.layer?.cornerRadius = 11
        root.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        let preview = parts.compactMap(\.png).first.flatMap { NSImage(data:$0) }
        let icon = NSImageView(frame:CGRect(x:12,y:12,width:20,height:20))
        icon.image = preview ?? NSImage(systemSymbolName:"doc.on.doc",accessibilityDescription:"拖动文字")
        icon.contentTintColor = .systemMint
        if preview != nil {
            icon.frame = CGRect(x:8,y:4,width:62,height:36)
            icon.imageScaling = .scaleProportionallyUpOrDown
        }
        let text = preview == nil ? parts.map(\.text).joined(separator:" ") : "选区截图"
        let label = NSTextField(labelWithString:String(text.prefix(90)).replacingOccurrences(of:"\n",with:"  "))
        label.frame = CGRect(x:preview == nil ? 41 : 78,y:13,width:preview == nil ? 176 : 145,height:18)
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        root.addSubview(icon)
        root.addSubview(label)
        panel.orderFront(nil)
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            let pop = CAKeyframeAnimation(keyPath:"transform.scale")
            pop.values = [0.82,1.03,1]; pop.duration = 0.19
            root.layer?.add(pop,forKey:"lift")
        }
        card = panel
    }
}
