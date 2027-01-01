import AppKit

/// A window in Bridge to try Everywhere in, with a message to answer. It
/// works without Accessibility: Bridge reads its own text view directly.
final class PracticeWindow: NSObject, NSWindowDelegate {
    static let title = "Everywhere practice"
    static let message = "Tom Becker (Acme) wrote:\nHi! Could you confirm the October invoice total, and when it is due?\nThanks, Tom"

    let window: NSWindow
    let textView: NSTextView
    let field: PracticeField
    private let status = NSTextField(wrappingLabelWithString: "")
    var onClose: (() -> Void)?

    override init() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 620, height: 440), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = PracticeWindow.title
        window.isReleasedWhenClosed = false
        let scroll = NSTextView.scrollableTextView()
        textView = scroll.documentView as! NSTextView
        field = PracticeField()
        super.init()
        field.textView = textView
        window.delegate = self

        textView.font = .systemFont(ofSize: 15)
        textView.isRichText = false
        textView.allowsUndo = true
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.isAutomaticSpellingCorrectionEnabled = false
        textView.textContainerInset = NSSize(width: 6, height: 8)
        textView.setAccessibilityLabel("Practice reply")

        let message = NSTextField(wrappingLabelWithString: PracticeWindow.message)
        message.font = .systemFont(ofSize: 13)
        message.textColor = .secondaryLabelColor
        status.font = .systemFont(ofSize: 12)
        status.textColor = .secondaryLabelColor

        scroll.borderType = .bezelBorder
        let stack = NSStackView(views: [message, scroll, status])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: 18, left: 18, bottom: 18, right: 18)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = NSView()
        content.addSubview(stack)
        window.contentView = content
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            scroll.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -36),
            scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 220),
            message.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -36),
            status.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -36),
        ])
    }

    func show(activate: Bool = true) {
        if !window.isVisible { window.center() }
        window.makeFirstResponder(textView)
        if activate {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        } else {
            window.orderFrontRegardless()
        }
    }

    func setStatus(_ text: String) {
        status.stringValue = text
    }

    var statusText: String { status.stringValue }

    func windowWillClose(_ notification: Notification) {
        onClose?()
    }
}

/// The practice window's text view, read and written directly.
final class PracticeField: EverywhereField {
    weak var textView: NSTextView?
    let bundleId = EverywhereConfig.practiceBundle
    let appName = "Practice"
    let windowTitle = PracticeWindow.title
    let role = "AXTextArea"
    let subrole: String? = nil
    let url: String? = nil

    func read() -> FieldText? {
        guard let textView else { return nil }
        return FieldText.slice(textView.string, selection: textView.selectedRange())
    }

    func fullText(limit: Int) -> String? {
        guard let text = textView?.string, (text as NSString).length <= limit else { return nil }
        return text
    }

    func caretRect() -> CGRect? {
        guard let textView, textView.window != nil else { return nil }
        var actual = NSRange()
        let rect = textView.firstRect(forCharacterRange: NSRange(location: textView.selectedRange().location, length: 0), actualRange: &actual)
        return rect.height > 0 ? rect : nil
    }

    func textLeft() -> CGFloat? {
        guard let textView, let window = textView.window else { return nil }
        let x = textView.textContainerOrigin.x + (textView.textContainer?.lineFragmentPadding ?? 0)
        return window.convertToScreen(NSRect(origin: textView.convert(NSPoint(x: x, y: 0), to: nil), size: .zero)).minX
    }

    func fieldRight() -> CGFloat? {
        guard let textView, let window = textView.window else { return nil }
        let visible = textView.convert(textView.visibleRect, to: nil)
        return window.convertToScreen(visible).maxX - textView.textContainerInset.width
    }

    func visibleText() -> String { PracticeWindow.message }

    func insert(_ text: String) -> Bool {
        guard let textView else { return false }
        textView.insertText(text, replacementRange: textView.selectedRange())
        return true
    }

    func replace(_ range: NSRange, expected: String?, with text: String) -> Bool {
        guard let textView else { return false }
        let ns = textView.string as NSString
        guard range.location + range.length <= ns.length else { return false }
        if let expected, ns.substring(with: range) != expected { return false }
        textView.insertText(text, replacementRange: range)
        return true
    }

    func select(_ range: NSRange) {
        textView?.setSelectedRange(range)
    }

    func unconfirmed() -> Bool? { textView?.hasMarkedText() }

    func isSame(as other: EverywhereField) -> Bool { other === self }
}
