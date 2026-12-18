import AppKit
import ApplicationServices

enum PageText {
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

    static func normalized(_ text: String) -> String {
        text.replacingOccurrences(of: "\u{00A0}", with: " ")
    }

    static let blankLineAllowance = 64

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

    static func fullDraft(_ raw: String, caretEnd: Int, limit: Int, truncated: Bool) -> String? {
        let text = normalized(raw) as NSString
        guard caretEnd <= text.length else { return nil }
        let rest = text.substring(from: caretEnd)
        if truncated, blankLine(in: rest) == nil { return nil }
        let length = caretEnd + draftEnd(after: rest)
        return length <= limit ? text.substring(to: length) : nil
    }
}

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

    func fullText(limit: Int) -> String? {
        guard let page = ends(), let selection = selection() else { return nil }
        let end = selection.location + selection.length
        let stop = min(page.length, limit + PageText.blankLineAllowance)
        guard end <= stop, let raw = text(from: 0, to: stop, page) else { return nil }
        return PageText.fullDraft(raw, caretEnd: end, limit: limit, truncated: stop < page.length)
    }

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

    func insert(_ text: String) -> Bool {
        if text.isEmpty {
            if let selection = selection(), selection.length > 0 { Typist.key(51, pid: pid) }
            return true
        }
        Typist.type(text, pid: pid)
        return true
    }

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

    func isSame(as other: EverywhereField) -> Bool {
        guard let other = other as? PageField else { return false }
        return CFEqual(element, other.element)
    }
}
