import AppKit
import ApplicationServices

/// The text of a page made editable as a whole (Mail's compose body), cut
/// where the person's draft ends. Pure, so the native tests pin it.
enum PageText {
    /// Where the draft ends in the text after the caret, in UTF-16: at the
    /// first blank line (Mail puts one before the quoted message and the
    /// signature), else at the end less trailing blanks.
    static func draftEnd(after: String) -> Int {
        blankLine(in: after) ?? trimmedLength(after)
    }

    static func blankLine(in text: String) -> Int? {
        let ns = text as NSString
        var index = 0
        while index < ns.length {
            if ns.character(at: index) == 10 {
                var next = index + 1
                while next < ns.length, [32, 9, 0xA0].contains(ns.character(at: next)) { next += 1 }
                if next < ns.length, ns.character(at: next) == 10 { return index }
            }
            index += 1
        }
        return nil
    }

    static func trimmedLength(_ text: String) -> Int {
        let ns = text as NSString
        var end = ns.length
        while end > 0, let scalar = Unicode.Scalar(ns.character(at: end - 1)), CharacterSet.whitespacesAndNewlines.contains(scalar) {
            end -= 1
        }
        return end
    }

    /// WebKit keeps typed trailing spaces as no-break spaces; the same length in UTF-16.
    static func normalized(_ text: String) -> String {
        text.replacingOccurrences(of: "\u{00A0}", with: " ")
    }

    /// Enough room past `limit` to see a blank line (`\n\n` or whitespace-only)
    /// that ends a draft right at `limit`.
    static let blankLineAllowance = 64

    /// The field around the caret: `caret` and `selectionLength` count from
    /// the page's start; `after` runs from the selection's end and may go past
    /// the draft, which is cut here.
    static func fieldText(caret: Int, selectionLength: Int, before: String, selected: String, after: String) -> FieldText {
        let rest = normalized(after) as NSString
        let draft = rest.substring(to: draftEnd(after: rest as String))
        return FieldText(
            before: EverywhereText.tail(normalized(before), FieldText.beforeLimit),
            selected: EverywhereText.head(normalized(selected), FieldText.selectedLimit),
            after: EverywhereText.head(draft, FieldText.afterLimit),
            length: caret + selectionLength + (draft as NSString).length,
            selection: NSRange(location: caret, length: selectionLength))
    }

    /// Cuts `raw` (from the page's start) at the draft's end, returning nil
    /// when the draft exceeds `limit` or runs past a truncated read with no
    /// blank line.
    static func fullDraft(_ raw: String, caretEnd: Int, limit: Int, truncated: Bool) -> String? {
        let text = normalized(raw) as NSString
        guard caretEnd <= text.length else { return nil }
        let rest = text.substring(from: caretEnd)
        if truncated, blankLine(in: rest) == nil { return nil }
        let length = caretEnd + draftEnd(after: rest)
        return length <= limit ? text.substring(to: length) : nil
    }
}

/// A page editable as a whole, read and written through WebKit's text
/// markers: the focused `AXWebArea` has no `AXValue` or
/// `AXSelectedTextRange`, and ignores `AXSelectedText` writes, so text goes in
/// by typing. Offsets count from the page's start, as `AXIndexForTextMarker` does.
final class PageField: EverywhereField {
    let element: AXUIElement
    let pid: pid_t
    let bundleId: String
    let appName: String
    let windowTitle: String
    let role = "AXWebArea"
    let subrole: String? = nil
    let url: String?
    private let window: AXUIElement?

    init(element: AXUIElement, pid: pid_t, app: NSRunningApplication?, window: AXUIElement?) {
        self.element = element
        self.pid = pid
        self.bundleId = app?.bundleIdentifier ?? ""
        self.appName = app?.localizedName ?? ""
        self.window = window
        self.windowTitle = window.flatMap { AX.string($0, kAXTitleAttribute) } ?? ""
        self.url = window.flatMap { AX.string($0, kAXDocumentAttribute) }.flatMap { $0.hasPrefix("http") ? $0 : nil }
    }

    private struct Ends {
        let start: AXTextMarker
        let end: AXTextMarker
        let length: Int
    }

    private func ends() -> Ends? {
        guard let start = AX.marker(AX.value(element, "AXStartTextMarker")),
              let end = AX.marker(AX.value(element, "AXEndTextMarker")),
              let length = AX.index(element, of: end) else { return nil }
        return Ends(start: start, end: end, length: length)
    }

    /// The marker `index` characters into the page; its ends exactly.
    private func marker(at index: Int, _ page: Ends) -> AXTextMarker? {
        if index <= 0 { return page.start }
        if index >= page.length { return page.end }
        return AX.marker(element, at: index)
    }

    private func text(from start: Int, to end: Int, _ page: Ends) -> String? {
        guard end > start else { return "" }
        guard let from = marker(at: start, page), let to = marker(at: end, page) else { return nil }
        return AX.string(element, from: from, to: to)
    }

    private func selection() -> NSRange? {
        guard let range = AX.selectedMarkerRange(element),
              let start = AX.index(element, of: AXTextMarkerRangeCopyStartMarker(range)),
              let end = AX.index(element, of: AXTextMarkerRangeCopyEndMarker(range)), end >= start else { return nil }
        return NSRange(location: start, length: end - start)
    }

    func read() -> FieldText? {
        guard let page = ends(), let selection = selection() else { return nil }
        let end = selection.location + selection.length
        guard let before = text(from: max(0, selection.location - FieldText.beforeLimit), to: selection.location, page),
              let selected = text(from: selection.location, to: min(end, selection.location + FieldText.selectedLimit), page),
              let after = text(from: end, to: min(page.length, end + FieldText.afterLimit), page) else { return nil }
        return PageText.fieldText(caret: selection.location, selectionLength: selection.length, before: before, selected: selected, after: after)
    }

    /// The draft from the page's start, when it ends within `limit`.
    func fullText(limit: Int) -> String? {
        guard let page = ends(), let selection = selection() else { return nil }
        let end = selection.location + selection.length
        let stop = min(page.length, limit + PageText.blankLineAllowance)
        guard end <= stop, let raw = text(from: 0, to: stop, page) else { return nil }
        return PageText.fullDraft(raw, caretEnd: end, limit: limit, truncated: stop < page.length)
    }

    /// Where the draft ends past `end`, or nil if no blank line appears within `window`.
    private func draftEndIndex(after end: Int, page: Ends, window: Int) -> Int? {
        let stop = min(page.length, end + window)
        guard let tail = text(from: end, to: stop, page) else { return nil }
        let normalized = PageText.normalized(tail)
        if let blank = PageText.blankLine(in: normalized) { return end + blank }
        return stop < page.length ? nil : end + PageText.trimmedLength(normalized)
    }

    func caretRect() -> CGRect? {
        guard let range = AX.selectedMarkerRange(element) else { return nil }
        let start = AXTextMarkerRangeCopyStartMarker(range)
        let previous = AX.previousMarker(element, before: start).flatMap { AX.bounds(element, from: $0, to: start) }
        guard let caret = OverlayGeometry.caret(collapsed: AX.bounds(element, from: start, to: start), previousCharacter: previous) else { return nil }
        return OverlayGeometry.cocoaRect(fromAX: caret, primaryHeight: AX.primaryHeight)
    }

    func textLeft() -> CGFloat? {
        guard let range = AX.selectedMarkerRange(element),
              let line = AX.lineStart(element, of: AXTextMarkerRangeCopyStartMarker(range)),
              let next = AX.nextMarker(element, after: line),
              let rect = AX.bounds(element, from: line, to: next), rect.height > 0, rect.origin != .zero else { return frame()?.minX }
        return rect.minX
    }

    func fieldRight() -> CGFloat? { frame()?.maxX }

    private func frame() -> CGRect? {
        guard let position = AX.point(element, kAXPositionAttribute), let size = AX.size(element, kAXSizeAttribute) else { return nil }
        return OverlayGeometry.cocoaRect(fromAX: CGRect(origin: position, size: size), primaryHeight: AX.primaryHeight)
    }

    /// The message being answered (the page below the draft), then the
    /// window's other text (recipients, subject).
    func visibleText() -> String {
        var pieces: [String] = []
        if let page = ends(), let selection = selection(),
           let from = draftEndIndex(after: selection.location + selection.length, page: page, window: 2500) {
            if let quoted = self.text(from: from, to: min(page.length, from + 2500), page) {
                let trimmed = PageText.normalized(quoted).trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { pieces.append(trimmed) }
            }
        }
        let used = pieces.reduce(0) { $0 + $1.count }
        if let window, used < 3000 {
            let rest = AX.visibleText(in: window, skipping: element, limit: 3000 - used)
            if !rest.isEmpty { pieces.append(rest) }
        }
        return pieces.joined(separator: "\n")
    }

    /// Typed: the page ignores `AXSelectedText` writes. Typing replaces the
    /// selection; nothing to type deletes it.
    func insert(_ text: String) -> Bool {
        if text.isEmpty {
            if let selection = selection(), selection.length > 0 { Typist.key(51, pid: pid) }
            return true
        }
        Typist.type(text, pid: pid)
        return true
    }

    /// Selects the range and types over it, after checking it still holds
    /// `expected`. When the page will not take that exact selection it
    /// refuses: select all would take the quoted message too.
    func replace(_ range: NSRange, expected: String?, with text: String) -> Bool {
        guard let page = ends(), range.location >= 0, range.location + range.length <= page.length else { return false }
        if let expected {
            guard let now = self.text(from: range.location, to: range.location + range.length, page),
                  PageText.normalized(now) == PageText.normalized(expected) else { return false }
        }
        select(range)
        guard selection() == range else { return false }
        return insert(text)
    }

    func select(_ range: NSRange) {
        guard let page = ends(), let start = marker(at: range.location, page),
              let end = marker(at: range.location + range.length, page) else { return }
        AXUIElementSetAttributeValue(element, "AXSelectedTextMarkerRange" as CFString, AXTextMarkerRangeCreate(nil, start, end))
    }

    func unconfirmed() -> Bool? { AX.unconfirmed(element) }

    func isSame(as other: EverywhereField) -> Bool {
        guard let other = other as? PageField else { return false }
        return CFEqual(element, other.element)
    }
}
