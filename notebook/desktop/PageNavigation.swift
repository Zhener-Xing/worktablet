import AppKit

/// The native title bar hosts these controls on both pages.
@MainActor
final class PageNavigation: NSView {
    private let pages = [("书架", "⌘1"), ("图书馆", "⌘3")]
    private var tabs: [PageTab] = []
    var onSelect: ((Int) -> Void)?
    var selection = 0 {
        didSet {
            for tab in tabs { tab.current = tab.tag == selection }
        }
    }
    var currentTitle: String { pages[selection].0 }

    init() {
        super.init(frame: NSRect(x: 0, y: 0, width: 202, height: 26))
        // Widths follow the label lengths, leaving equal gaps and room at the window edge.
        var left: CGFloat = 0
        for (index, page) in pages.enumerated() {
            let tab = PageTab(title: page.0, target: self, action: #selector(selectPage(_:)))
            tab.isBordered = false
            tab.tag = index
            tab.toolTip = page.0 + "  " + page.1
            tab.setAccessibilityRole(.radioButton)
            tab.setAccessibilityLabel(page.0)
            tab.current = index == selection
            let width = CGFloat(page.0.count) * 13 + 28
            tab.frame = NSRect(x: left, y: 0, width: width, height: bounds.height)
            tab.autoresizingMask = [.height]
            addSubview(tab)
            tabs.append(tab)
            left += width
        }
        setFrameSize(NSSize(width: left + 10, height: bounds.height))
    }

    required init?(coder: NSCoder) { fatalError("Programmatic view") }

    @objc private func selectPage(_ sender: NSButton) {
        onSelect?(sender.tag)
    }
}

private final class PageTab: NSButton {
    var current = false {
        didSet {
            setAccessibilityValue(current ? 1 : 0)
            needsDisplay = true
        }
    }
    private var hoverArea: NSTrackingArea?
    private var hovering = false { didSet { needsDisplay = true } }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverArea { removeTrackingArea(hoverArea) }
        let tracking = NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeInKeyWindow, .mouseEnteredAndExited],
                                      owner: self, userInfo: nil)
        addTrackingArea(tracking)
        hoverArea = tracking
    }

    override func mouseEntered(with event: NSEvent) { hovering = true }
    override func mouseExited(with event: NSEvent) { hovering = false }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let green = dark ? NSColor(srgbRed: 0.49, green: 0.83, blue: 0.70, alpha: 1)
                         : NSColor(srgbRed: 0.13, green: 0.42, blue: 0.34, alpha: 1)
        let ink = dark ? NSColor(white: 0.76, alpha: 1)
                       : NSColor(srgbRed: 0.33, green: 0.38, blue: 0.36, alpha: 1)
        if isHighlighted || (hovering && !current) {
            green.withAlphaComponent(isHighlighted ? 0.13 : 0.07).setFill()
            NSBezierPath(roundedRect: bounds.insetBy(dx: 4, dy: 2), xRadius: 5, yRadius: 5).fill()
        }
        let label = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 13, weight: current ? .semibold : .regular),
            .foregroundColor: current || hovering ? green : ink
        ])
        let size = label.size()
        label.draw(at: NSPoint(x: round(bounds.midX - size.width / 2),
                               y: floor(bounds.midY - size.height / 2)))
        if current {
            let y = isFlipped ? bounds.maxY - 3 : bounds.minY + 1
            let line = NSRect(x: bounds.midX - 10, y: y, width: 20, height: 2)
            green.setFill()
            NSBezierPath(roundedRect: line, xRadius: 1, yRadius: 1).fill()
        }
    }
}
