import AppKit

/// Hold ⌥⌘ over any app: a question box that answers from the person's own
/// work and links its sources. It takes the keyboard without bringing Bridge
/// forward, so Esc hands focus straight back to the app underneath.
final class AskPanel: NSObject, NSTextFieldDelegate, NSWindowDelegate {
    static let width: CGFloat = 600
    let panel = EverywherePanel(size: CGSize(width: AskPanel.width, height: 120), focusable: true)
    let question = NSTextField()
    let include = NSButton(checkboxWithTitle: "", target: nil, action: nil)
    let status = NSTextField(labelWithString: "")
    let answer = NSTextField(wrappingLabelWithString: "")
    /// What a lookup without read-only limits ran, so the person sees it.
    let ran = NSTextField(wrappingLabelWithString: "")
    private let sources = NSStackView()
    private let stack = NSStackView()
    private var links: [URL] = []
    var onAsk: ((String, Bool) -> Void)?
    var onClose: (() -> Void)?
    private(set) var shownSources: [EverywhereSource] = []

    override init() {
        super.init()
        let effect = NSVisualEffectView()
        effect.material = .popover
        effect.state = .active
        effect.blendingMode = .behindWindow
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 12
        effect.layer?.masksToBounds = true
        panel.contentView = effect
        panel.delegate = self
        panel.hasShadow = true

        question.placeholderString = "Ask about your work"
        question.font = .systemFont(ofSize: 17)
        question.isBordered = false
        question.drawsBackground = false
        question.focusRingType = .none
        question.delegate = self
        question.setAccessibilityLabel("Ask about your work")
        include.target = self
        include.action = #selector(includeChanged)
        status.font = .systemFont(ofSize: 12)
        status.textColor = .secondaryLabelColor
        answer.font = .systemFont(ofSize: 14)
        answer.isSelectable = true
        answer.preferredMaxLayoutWidth = AskPanel.width - 32
        sources.orientation = .vertical
        sources.alignment = .leading
        sources.spacing = 2
        ran.font = .systemFont(ofSize: 11)
        ran.textColor = .secondaryLabelColor
        ran.preferredMaxLayoutWidth = AskPanel.width - 32
        ran.isHidden = true

        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        for view in [question, include, status, answer, sources, ran] as [NSView] { stack.addArrangedSubview(view) }
        question.widthAnchor.constraint(equalToConstant: AskPanel.width - 32).isActive = true
        stack.translatesAutoresizingMaskIntoConstraints = false
        effect.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: effect.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: effect.trailingAnchor),
            stack.topAnchor.constraint(equalTo: effect.topAnchor),
        ])
    }

    var open: Bool { panel.isVisible }

    /// `front` names the app in front ("Mail · Re: October invoice"), or nil.
    func open(front: String?, include on: Bool) {
        question.stringValue = ""
        status.stringValue = ""
        answer.stringValue = ""
        setSources([])
        setRan([])
        include.isHidden = front == nil
        include.title = front.map { "Include \($0)" } ?? ""
        include.state = on && front != nil ? .on : .off
        answer.isHidden = true
        status.isHidden = true
        fit()
        let screen = Overlay.visibleFrame(at: NSEvent.mouseLocation)
        panel.setFrameTopLeftPoint(CGPoint(x: screen.midX - AskPanel.width / 2, y: screen.maxY - screen.height * 0.22))
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(question)
    }

    var includesFront: Bool { !include.isHidden && include.state == .on }

    func showThinking() {
        status.stringValue = "Looking through your work…"
        status.isHidden = false
        answer.isHidden = true
        setSources([])
        setRan([])
        fit()
    }

    func show(answer text: String, sources found: [EverywhereSource], calls: [EverywhereToolCall] = []) {
        status.isHidden = true
        answer.stringValue = text
        answer.isHidden = false
        setSources(found)
        setRan(calls)
        fit()
    }

    private(set) var shownRan = ""

    private func setRan(_ calls: [EverywhereToolCall]) {
        shownRan = EverywhereText.ranLine(calls)
        ran.stringValue = shownRan
        ran.isHidden = shownRan.isEmpty
    }

    func show(error: String) {
        status.stringValue = error
        status.isHidden = false
        answer.isHidden = true
        fit()
    }

    func close() {
        guard panel.isVisible else { return }
        panel.orderOut(nil)
        onClose?()
    }

    private func setSources(_ found: [EverywhereSource]) {
        shownSources = found
        links = []
        for view in sources.arrangedSubviews { sources.removeArrangedSubview(view); view.removeFromSuperview() }
        for source in found {
            let label = source.title.isEmpty ? source.app : "\(source.app) · \(source.title)"
            if let link = source.link, let url = URL(string: link), url.scheme == "https" || url.scheme == "http" {
                let button = NSButton(title: label, target: self, action: #selector(openSource(_:)))
                button.isBordered = false
                button.contentTintColor = .linkColor
                button.font = .systemFont(ofSize: 12)
                button.tag = links.count
                links.append(url)
                sources.addArrangedSubview(button)
            } else {
                let text = NSTextField(labelWithString: label)
                text.font = .systemFont(ofSize: 12)
                text.textColor = .secondaryLabelColor
                sources.addArrangedSubview(text)
            }
        }
        sources.isHidden = found.isEmpty
    }

    private func fit() {
        stack.layoutSubtreeIfNeeded()
        let height = min(max(stack.fittingSize.height, 64), 520)
        let top = panel.frame.maxY
        panel.setContentSize(CGSize(width: AskPanel.width, height: height))
        if panel.isVisible { panel.setFrameTopLeftPoint(CGPoint(x: panel.frame.minX, y: top)) }
    }

    func submit() {
        let text = question.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        onAsk?(text, includesFront)
    }

    @objc private func includeChanged() {}

    @objc private func openSource(_ sender: NSButton) {
        guard links.indices.contains(sender.tag) else { return }
        NSWorkspace.shared.open(links[sender.tag])
    }

    // Return asks; Esc closes.
    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        if selector == #selector(NSResponder.insertNewline(_:)) {
            submit()
            return true
        }
        if selector == #selector(NSResponder.cancelOperation(_:)) {
            close()
            return true
        }
        return false
    }

    func windowDidResignKey(_ notification: Notification) {
        close()
    }
}
