import AppKit
import SwiftUI

final class MenuCardScrollView: NSScrollView {
    private let cardWidth: CGFloat
    private var viewportSize = NSSize.zero
    private var documentHeight: CGFloat = 0
    private var measuring = false
    private var scheduled = false
    private var scheduledMaximumHeight: CGFloat?
    private var scheduledResetScroll = false
    private var scheduledTransition = false

    init(document: NSView, width: CGFloat, maximumHeight: CGFloat) {
        cardWidth = width
        super.init(frame: .zero)
        borderType = .noBorder
        drawsBackground = false
        hasHorizontalScroller = false
        hasVerticalScroller = false
        document.wantsLayer = true
        documentView = document
        updateSize(maximumHeight: maximumHeight, resetScroll: true)
    }

    required init?(coder: NSCoder) { nil }

    override var intrinsicContentSize: NSSize { viewportSize }
    override var fittingSize: NSSize { viewportSize }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let screen = window?.screen else { return }
        updateSize(maximumHeight: Self.maximumHeight(on: screen))
    }

    static func maximumHeight(on screen: NSScreen?) -> CGFloat {
        max(1, (screen?.visibleFrame.height ?? 800) - 210)
    }

    func updateSize(maximumHeight: CGFloat, resetScroll: Bool = false) {
        guard !measuring else {
            scheduleUpdateSize(maximumHeight: maximumHeight, resetScroll: resetScroll)
            return
        }
        guard let document = documentView else { return }
        measuring = true
        defer { measuring = false }
        let oldMaximumOffset = max(0, documentHeight - contentView.bounds.height)
        let oldTopOffset = document.isFlipped ? contentView.bounds.minY : oldMaximumOffset - contentView.bounds.minY

        document.setFrameSize(NSSize(width: cardWidth, height: document.frame.height))
        document.layoutSubtreeIfNeeded()
        documentHeight = max(1, ceil(document.fittingSize.height))
        document.setFrameSize(NSSize(width: cardWidth, height: documentHeight))
        let size = NSSize(width: cardWidth, height: min(documentHeight, max(1, maximumHeight)))
        let sizeChanged = viewportSize != size
        viewportSize = size
        if sizeChanged {
            setFrameSize(size)
            invalidateIntrinsicContentSize()
            tile()
        }

        let maximumOffset = max(0, documentHeight - contentView.bounds.height)
        let topOffset = resetScroll ? 0 : min(maximumOffset, max(0, oldTopOffset))
        contentView.scroll(to: NSPoint(x: 0, y: document.isFlipped ? topOffset : maximumOffset - topOffset))
        reflectScrolledClipView(contentView)
    }

    func scheduleUpdateSize(maximumHeight: CGFloat, resetScroll: Bool = false, animateTransition: Bool = false) {
        scheduledMaximumHeight = maximumHeight
        scheduledResetScroll = scheduledResetScroll || resetScroll
        scheduledTransition = scheduledTransition || animateTransition
        guard !scheduled else { return }
        scheduled = true
        MenuRunLoop.schedule { [weak self] in
            guard let self = self else { return }
            self.scheduled = false
            let maximumHeight = self.scheduledMaximumHeight ?? maximumHeight
            let resetScroll = self.scheduledResetScroll
            let animateTransition = self.scheduledTransition
            self.scheduledMaximumHeight = nil
            self.scheduledResetScroll = false
            self.scheduledTransition = false
            if let hosting = self.documentView as? NSHostingView<MenuCard> {
                hosting.rootView = MenuCard(state: hosting.rootView.state)
            }
            self.updateSize(maximumHeight: maximumHeight, resetScroll: resetScroll)
            self.documentView?.layoutSubtreeIfNeeded()
            self.documentView?.displayIfNeeded()
            if animateTransition { self.animateDocumentTransition() }
        }
    }

    private func animateDocumentTransition() {
        guard window != nil, let layer = documentView?.layer else { return }
        let key = "providerTransition"
        layer.removeAnimation(forKey: key)
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.5
        fade.toValue = 1.0
        fade.duration = 0.2
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(fade, forKey: key)
    }
}

enum MenuAppearance {
    static func pin(_ menu: NSMenu, to appearance: NSAppearance = NSApplication.shared.effectiveAppearance) {
        menu.appearance = appearance
        for item in menu.items {
            if let submenu = item.submenu { pin(submenu, to: appearance) }
        }
    }
}

final class MenuCardItem: NSMenuItem {
    override var isHighlighted: Bool { false }
}
