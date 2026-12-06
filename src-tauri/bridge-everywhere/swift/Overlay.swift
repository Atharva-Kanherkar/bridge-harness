import AppKit

/// A panel that never takes focus or clicks, above other apps' windows and
/// in every Space. "Hide in screen shares" keeps it out of captures.
class EverywherePanel: NSPanel {
    init(size: CGSize, focusable: Bool) {
        super.init(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        isFloatingPanel = true
        level = .popUpMenu
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        backgroundColor = .clear
        isOpaque = false
        hasShadow = false
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        canTakeFocus = focusable
        becomesKeyOnlyIfNeeded = !focusable
    }

    private var canTakeFocus = false
    override var canBecomeKey: Bool { canTakeFocus }
    override var canBecomeMain: Bool { false }

    func hideFromShares(_ hidden: Bool) {
        sharingType = hidden ? .none : .readOnly
    }
}

/// Ghost text at the caret, and a chip under it naming the sources and the key.
final class Overlay {
    let panel = EverywherePanel(size: CGSize(width: 10, height: 10), focusable: false)
    private let ghost = NSTextField(wrappingLabelWithString: "")
    private let chipBox = ChipView()
    private let chip = NSTextField(labelWithString: "")
    private(set) var shownText = ""
    private(set) var shownChip = ""

    init() {
        panel.ignoresMouseEvents = true
        let content = NSView()
        panel.contentView = content
        ghost.textColor = .placeholderTextColor
        ghost.isSelectable = false
        ghost.drawsBackground = false
        ghost.lineBreakMode = .byWordWrapping
        chip.font = .systemFont(ofSize: 11, weight: .medium)
        chip.textColor = .secondaryLabelColor
        chipBox.addSubview(chip)
        content.addSubview(ghost)
        content.addSubview(chipBox)
        panel.hideFromShares(true)
    }

    var visible: Bool { panel.isVisible }

    /// Ghost text from the caret, wrapped like the field's own text.
    func show(text: String, chip chipText: String, caret: CGRect, textLeft: CGFloat?, fieldRight: CGFloat?) {
        let visible = Overlay.visibleFrame(at: CGPoint(x: caret.midX, y: caret.midY))
        let placement = OverlayGeometry.placement(caret: caret, textLeft: textLeft, fieldRight: fieldRight, visible: visible)
        let size = OverlayGeometry.fontSize(caretHeight: caret.height)
        let style = NSMutableParagraphStyle()
        style.firstLineHeadIndent = placement.firstLineIndent
        style.lineBreakMode = .byWordWrapping
        let shown = placement.nextLine ? text.trimmingCharacters(in: .whitespaces) : text
        ghost.attributedStringValue = NSAttributedString(string: shown, attributes: [
            .font: NSFont.systemFont(ofSize: size), .foregroundColor: NSColor.placeholderTextColor, .paragraphStyle: style,
        ])
        ghost.preferredMaxLayoutWidth = placement.width
        let ghostSize = ghost.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: placement.width, height: 2000)) ?? .zero
        layout(ghostSize: CGSize(width: placement.width, height: ceil(ghostSize.height)), chipText: chipText, chipIndent: Overlay.singleLine(ghostSize, size) ? placement.firstLineIndent : 0, placement: placement, visible: visible)
        shownText = text
        shownChip = chipText
    }

    /// Just the chip at the caret: Tab twice is writing.
    func showBusy(_ label: String, caret: CGRect) {
        let visible = Overlay.visibleFrame(at: CGPoint(x: caret.midX, y: caret.midY))
        let placement = OverlayGeometry.placement(caret: caret, textLeft: caret.maxX, fieldRight: nil, visible: visible)
        ghost.attributedStringValue = NSAttributedString(string: "")
        layout(ghostSize: CGSize(width: 0, height: caret.height), chipText: label, chipIndent: 0, placement: placement, visible: visible)
        shownText = ""
        shownChip = label
    }

    func hide() {
        panel.orderOut(nil)
        shownText = ""
        shownChip = ""
    }

    private func layout(ghostSize: CGSize, chipText: String, chipIndent: CGFloat, placement: OverlayGeometry.Placement, visible: CGRect) {
        chip.stringValue = chipText
        chipBox.isHidden = chipText.isEmpty
        let chipSize = chip.intrinsicContentSize
        let chipFrame = CGSize(width: chipText.isEmpty ? 0 : chipSize.width + 12, height: chipText.isEmpty ? 0 : chipSize.height + 6)
        let width = max(ghostSize.width, chipIndent + chipFrame.width)
        let height = ghostSize.height + (chipText.isEmpty ? 0 : chipFrame.height + 4)
        let frame = OverlayGeometry.frame(for: placement, size: CGSize(width: width, height: height), visible: visible)
        panel.setFrame(frame, display: false)
        ghost.frame = NSRect(x: 0, y: height - ghostSize.height, width: ghostSize.width, height: ghostSize.height)
        chipBox.frame = NSRect(x: chipIndent, y: 0, width: chipFrame.width, height: chipFrame.height)
        chip.frame = NSRect(x: 6, y: 3, width: chipSize.width, height: chipSize.height)
        panel.orderFrontRegardless()
    }

    static func singleLine(_ size: CGSize, _ fontSize: CGFloat) -> Bool {
        size.height < NSFont.systemFont(ofSize: fontSize).boundingRectForFont.height * 1.6
    }

    static func visibleFrame(at point: CGPoint) -> CGRect {
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return CGRect(x: 0, y: 0, width: 1440, height: 900) }
        return screens[OverlayGeometry.screen(containing: point, frames: screens.map(\.frame))].visibleFrame
    }
}

/// The chip's rounded box, drawn rather than layer-styled so it follows the
/// appearance and renders the same in a view snapshot.
final class ChipView: NSView {
    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 5, yRadius: 5)
        NSColor.windowBackgroundColor.withAlphaComponent(0.96).setFill()
        path.fill()
        NSColor.separatorColor.setStroke()
        path.lineWidth = 1
        path.stroke()
    }
}
