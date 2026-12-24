import AppKit

// The body and the tail share a single transparent panel and window shadow.
@MainActor
final class PetBubble: NSView {
    enum Tail { case none, bottom, left, right }
    static let depth: CGFloat = 12
    var tail: Tail = .none
    var tip: CGFloat = 0
    var body: CGRect {
        let d = Self.depth
        switch tail {
        case .none: return bounds
        case .bottom: return bounds.insetBy(dx:0,dy:d/2).offsetBy(dx:0,dy:d/2)
        case .left: return bounds.insetBy(dx:d/2,dy:0).offsetBy(dx:d/2,dy:0)
        case .right: return bounds.insetBy(dx:d/2,dy:0).offsetBy(dx:-d/2,dy:0)
        }
    }

    var fillColor = NSColor.white

    // Both the short voice strip and the resizable chat point to the same head.
    func place(in panel:NSPanel, content:NSView, frame rect:CGRect, tail:Tail = .none, tip:CGFloat = 0) {
        let changed = self.tail != tail || self.tip != tip || panel.frame.size != rect.size
        self.tail = tail
        self.tip = tip
        if panel.frame.size != rect.size { panel.setFrame(rect,display:false) }
        else if panel.frame.origin != rect.origin { panel.setFrameOrigin(rect.origin) }
        content.frame = body
        if changed {
            needsDisplay = true
            panel.invalidateShadow()
        }
    }

    func follow(_ head:CGPoint, in panel:NSPanel, content:NSView, size:CGSize, screen:NSScreen) {
        let safe = screen.visibleFrame.insetBy(dx:6,dy:6)
        let depth = Self.depth
        let w = min(size.width,safe.width-depth), h = min(size.height,safe.height-depth)
        let y = head.y + 5
        if y+h+depth <= safe.maxY && y >= safe.minY {
            let x = min(safe.maxX-w,max(safe.minX,head.x-w/2))
            place(in:panel,content:content,frame:CGRect(x:x,y:y,width:w,height:h+depth),
                  tail:.bottom,tip:min(w-25,max(25,head.x-x)))
        } else {
            let right = head.x < safe.midX
            let available = right ? safe.maxX-head.x-62 : head.x-58-safe.minX
            let width = min(w,max(panel.minSize.width,available-depth))
            let x = min(safe.maxX-width-depth,max(safe.minX,right ? head.x+62 : head.x-58-width-depth))
            let middle = head.y-43
            let bottom = min(safe.maxY-h,max(safe.minY,middle-h/2))
            place(in:panel,content:content,frame:CGRect(x:x,y:bottom,width:width+depth,height:h),
                  tail:right ? .left : .right,tip:min(h-18,max(18,middle-bottom)))
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let box = NSBezierPath(roundedRect:body.insetBy(dx:0.8,dy:0.8),xRadius:16,yRadius:16)
        func point(_ u: CGFloat, _ v: CGFloat) -> CGPoint {
            switch tail {
            case .bottom: return CGPoint(x:tip+u,y:v)
            case .left: return CGPoint(x:v,y:tip+u)
            case .right: return CGPoint(x:bounds.width-v,y:tip+u)
            case .none: return .zero
            }
        }
        let arrow = NSBezierPath()
        if tail != .none {
            arrow.move(to:point(-8,14))
            arrow.curve(to:point(-1,1.8),controlPoint1:point(-6,13),controlPoint2:point(-4,6))
            arrow.curve(to:point(1,1.8),controlPoint1:point(-0.4,1),controlPoint2:point(0.4,1))
            arrow.curve(to:point(8,14),controlPoint1:point(4,6),controlPoint2:point(6,13))
        }
        NSColor(calibratedRed:0.22,green:0.15,blue:0.2,alpha:tail == .none ? 0.13 : 0.32).setStroke()
        box.lineWidth = 1.6
        arrow.lineWidth = 1.6
        box.stroke()
        arrow.stroke()
        fillColor.setFill()
        box.fill()
        arrow.fill()
    }
}
