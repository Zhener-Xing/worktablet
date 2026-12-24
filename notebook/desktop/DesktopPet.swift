import AppKit
import ImageIO

// Saved positions use the centre of the square and the work area's top left,
// matching the previous desktop pet's position.json, including secondary displays.
struct PetPosition: Codable {
    let id: Int
    let u, v: CGFloat
    static let side: CGFloat = 192

    init(origin: CGPoint, id: Int, area: CGRect) {
        self.id = id
        u = (origin.x + Self.side/2 - area.minX) / area.width
        v = (area.maxY - origin.y - Self.side/2) / area.height
    }

    func origin(in area: CGRect) -> CGPoint {
        Self.fit(CGPoint(x: area.minX + area.width * u - Self.side/2,
                         y: area.maxY - area.height * v - Self.side/2), in: area)
    }

    static func fit(_ point: CGPoint, in area: CGRect) -> CGPoint {
        // The idle silhouette has transparent margins. Keep the character visible.
        CGPoint(x: min(area.maxX-150, max(area.minX-44, point.x.rounded())),
                y: min(area.maxY-side, max(area.minY-4, point.y.rounded())))
    }
}

private extension NSScreen {
    var petDisplayID: Int {
        (deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.intValue ?? 0
    }
}

@MainActor
final class DesktopPet {
    var onAsk: (() -> Void)?
    var onHeadPosition: ((CGPoint?) -> Void)?
    private(set) var panel: PetPanel?
    private var saved: PetPosition?
    private let defaults: UserDefaults
    private let assets: URL
    private static let key = "desktopPet.position.v1"

    init(assets: URL = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/pet"),
         defaults: UserDefaults = .standard,
         legacyPosition: URL? = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first?.appendingPathComponent("zhixu-pet/position.json")) {
        self.assets = assets
        self.defaults = defaults
        let data = defaults.data(forKey: Self.key) ?? legacyPosition.flatMap { try? Data(contentsOf: $0) }
        if let data, let value = try? JSONDecoder().decode(PetPosition.self, from: data),
           value.u.isFinite, value.v.isFinite {
            saved = value
        }
        NotificationCenter.default.addObserver(self, selector: #selector(displaysChanged),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
    }

    func show(in owner: NSWindow) {
        if panel == nil {
            guard let pet = PetPanel(assets: assets) else {
                NSLog("桌宠图片无法加载")
                onHeadPosition?(nil)
                return
            }
            pet.onAsk = { [weak self] in self?.onAsk?() }
            pet.onHead = { [weak self] point in self?.onHeadPosition?(point) }
            pet.onDrop = { [weak self] position in
                self?.saved = position
                self?.defaults.set(try? JSONEncoder().encode(position), forKey: Self.key)
            }
            panel = pet
        }
        guard let panel, !panel.isVisible, let screen = owner.screen ?? NSScreen.main else { return }
        if saved == nil {
            let content = owner.convertToScreen(owner.contentLayoutRect)
            let x = defaults.object(forKey: "petX") as? Double ?? 1
            let y = defaults.object(forKey: "petY") as? Double ?? 0.96
            let p = CGPoint(x: content.minX + (content.width-PetPosition.side)*x,
                            y: content.maxY - PetPosition.side - (content.height-PetPosition.side)*y)
            saved = PetPosition(origin: PetPosition.fit(p, in: screen.visibleFrame),
                                id: screen.petDisplayID, area: screen.visibleFrame)
        }
        restore(fallback: screen)
    }

    private func restore(fallback: NSScreen) {
        guard let saved, let panel else { return }
        let display = NSScreen.screens.first { $0.petDisplayID == saved.id } ?? fallback
        panel.showIdle(at: saved.origin(in: display.visibleFrame))
    }

    @objc private func displaysChanged() {
        if panel?.isVisible == true, let screen = NSScreen.main { restore(fallback: screen) }
    }

    func suspend() { panel?.suspend() }

    func stop() {
        suspend()
        panel = nil
        onHeadPosition?(nil)
    }
}

private final class PetPortrait: NSImageView {
    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .openHand)
    }
}

@MainActor
final class PetPanel: NSPanel {
    var onAsk: (() -> Void)?
    var onHead: ((CGPoint) -> Void)?
    var onDrop: ((PetPosition) -> Void)?
    private let idle, lifted: NSImage
    private let portrait = PetPortrait()
    private var press: CGPoint?
    private(set) var dragging = false
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    // Decode just the 2x bitmap used by a Retina panel. Zero out nearly transparent
    // pixels so that WindowServer can pass clicks through the empty background.
    private static func pose(_ url: URL) -> NSImage? {
        let pixels = Int(PetPosition.side * 2)
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                       kCGImageSourceThumbnailMaxPixelSize: pixels,
                                       kCGImageSourceShouldCacheImmediately: true]
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let bitmap = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                  bytesPerRow: pixels*4, space: CGColorSpaceCreateDeviceRGB(),
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let bytes = bitmap.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
        bitmap.interpolationQuality = .high
        bitmap.draw(image, in: CGRect(x:0,y:0,width:pixels,height:pixels))
        for i in stride(from: 0, to: pixels*pixels*4, by: 4) where bytes[i+3] <= 38 {
            bytes[i] = 0; bytes[i+1] = 0; bytes[i+2] = 0; bytes[i+3] = 0
        }
        guard let scaled = bitmap.makeImage() else { return nil }
        return NSImage(cgImage: scaled, size: NSSize(width: PetPosition.side, height: PetPosition.side))
    }

    init?(assets: URL) {
        guard let idle = Self.pose(assets.appendingPathComponent("idle.png")),
              let lifted = Self.pose(assets.appendingPathComponent("drag.png")) else { return nil }
        self.idle = idle
        self.lifted = lifted
        super.init(contentRect: CGRect(origin:.zero, size:idle.size),
                   styleMask: [.borderless, .nonactivatingPanel], backing:.buffered, defer:false)
        isReleasedWhenClosed = false
        isFloatingPanel = true
        isMovable = false
        hidesOnDeactivate = false
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        animationBehavior = .none
        portrait.image = idle
        portrait.imageScaling = .scaleNone
        portrait.isEditable = false
        contentView = portrait
    }

    // Allow transparent padding to extend past the work area. Clamp only on drop.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    private func endPress() {
        if press != nil { NSCursor.pop() }
        press = nil
        dragging = false
    }

    func suspend() {
        endPress()
        orderOut(nil)
    }

    func showIdle(at point: CGPoint) {
        endPress()
        portrait.image = idle
        setFrameOrigin(point)
        if !isVisible { orderFrontRegardless() }
        onHead?(CGPoint(x: frame.minX + 94, y: frame.maxY - 20))
    }

    // Use screen coordinates throughout. AppKit keeps delivering the drag to the
    // window that received mouseDown even when the image under the cursor changes.
    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown:
            if press == nil { NSCursor.closedHand.push() }
            press = convertPoint(toScreen: event.locationInWindow)
        case .leftMouseDragged:
            guard let press else { return }
            let point = convertPoint(toScreen: event.locationInWindow)
            guard dragging || hypot(point.x - press.x, point.y - press.y) >= 3 else { return }
            if !dragging {
                dragging = true
                portrait.image = lifted
            }
            setFrameOrigin(Self.underPointer(point))
            onHead?(CGPoint(x: frame.minX + 87, y: frame.maxY - 5))
        case .leftMouseUp:
            guard dragging else {
                endPress()
                if event.clickCount == 2 { onAsk?() }
                return
            }
            let point = convertPoint(toScreen: event.locationInWindow)
            guard let display = NSScreen.screens.first(where: { $0.frame.contains(point) }) ?? screen ?? NSScreen.main else {
                suspend()
                return
            }
            let origin = PetPosition.fit(Self.underPointer(point), in: display.visibleFrame)
            showIdle(at: origin)
            onDrop?(PetPosition(origin: origin, id: display.petDisplayID, area: display.visibleFrame))
        default:
            super.sendEvent(event)
        }
    }

    private static func underPointer(_ point: CGPoint) -> CGPoint {
        // Jacket tip (881,480) in the 1254px PNG, measured from its top left.
        CGPoint(x: point.x.rounded() - 135, y: point.y.rounded() - (PetPosition.side - 73))
    }
}
