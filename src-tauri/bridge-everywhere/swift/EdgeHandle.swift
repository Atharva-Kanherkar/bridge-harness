import AppKit

/// A small handle on the right edge of the screen: click to pause Everywhere
/// for an hour, click again to resume.
final class EdgeHandle {
    let panel = EverywherePanel(size: CGSize(width: 12, height: 64), focusable: false)
    private let handle = HandleView()
    var onToggle: (() -> Void)?

    init() {
        panel.level = .statusBar
        panel.contentView = handle
        handle.onClick = { [weak self] in self?.onToggle?() }
        handle.setAccessibilityRole(.button)
    }

    var visible: Bool { panel.isVisible }
    var paused: Bool { handle.paused }

    func show(paused: Bool) {
        handle.paused = paused
        let label = paused ? "Resume Bridge Everywhere" : "Pause Bridge Everywhere for an hour"
        handle.toolTip = label
        handle.setAccessibilityLabel(label)
        let screen = NSScreen.main?.visibleFrame ?? NSScreen.screens.first?.visibleFrame ?? .zero
        panel.setFrame(CGRect(x: screen.maxX - 12, y: screen.midY - 32, width: 12, height: 64), display: true)
        panel.orderFrontRegardless()
    }

    func hide() {
        panel.orderOut(nil)
    }

    /// What a click does, for the E2E.
    func click() {
        onToggle?()
    }
}

final class HandleView: NSView {
    var paused = false {
        didSet { needsDisplay = true }
    }
    var onClick: (() -> Void)?

    override func draw(_ dirtyRect: NSRect) {
        let rect = bounds.insetBy(dx: 3, dy: 4)
        let path = NSBezierPath(roundedRect: rect, xRadius: rect.width / 2, yRadius: rect.width / 2)
        (paused ? NSColor.systemGray : NSColor.controlAccentColor).withAlphaComponent(0.85).setFill()
        path.fill()
    }

    override func mouseDown(with event: NSEvent) {
        onClick?()
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func accessibilityPerformPress() -> Bool {
        onClick?()
        return true
    }
}
