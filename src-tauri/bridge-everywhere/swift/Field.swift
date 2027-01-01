import AppKit
import ApplicationServices

/// What a field holds around the caret, bounded. Offsets are UTF-16, as
/// Accessibility and AppKit count them.
struct FieldText: Equatable {
    static let beforeLimit = 2000
    static let afterLimit = 500
    static let selectedLimit = 2000

    var before: String
    var selected: String
    var after: String
    var length: Int
    var selection: NSRange

    var whole: String { before + selected + after }
    /// Changes whenever the text or the caret does.
    var signature: String { "\(length):\(selection.location):\(selection.length):\(EverywhereText.tail(before, 80))" }

    static func slice(_ text: String, selection: NSRange) -> FieldText {
        let ns = text as NSString
        let location = min(max(selection.location, 0), ns.length)
        let length = min(max(selection.length, 0), ns.length - location)
        return FieldText(
            before: EverywhereText.tail(ns.substring(to: location), beforeLimit),
            selected: EverywhereText.head(ns.substring(with: NSRange(location: location, length: length)), selectedLimit),
            after: EverywhereText.head(ns.substring(from: location + length), afterLimit),
            length: ns.length,
            selection: NSRange(location: location, length: length))
    }
}

/// A text field Everywhere reads and writes: another app's over
/// Accessibility, or the practice field in Bridge's own window.
protocol EverywhereField: AnyObject {
    var bundleId: String { get }
    var appName: String { get }
    var windowTitle: String { get }
    var role: String { get }
    var subrole: String? { get }
    var url: String? { get }
    func read() -> FieldText?
    /// The whole text, when it is short enough to hold for an undo.
    func fullText(limit: Int) -> String?
    /// The caret, in AppKit screen coordinates.
    func caretRect() -> CGRect?
    /// Where text starts on the caret's line, and the field's right edge.
    func textLeft() -> CGFloat?
    func fieldRight() -> CGFloat?
    /// Text visible around the field (the message being answered), bounded.
    func visibleText() -> String
    /// Replace the selection, or insert at the caret.
    func insert(_ text: String) -> Bool
    /// Replace one range, after checking it still holds `expected`.
    func replace(_ range: NSRange, expected: String?, with text: String) -> Bool
    func select(_ range: NSRange)
    /// Whether an input method's text here is unconfirmed; nil when the app does not say.
    func unconfirmed() -> Bool?
    func isSame(as other: EverywhereField) -> Bool
}

extension EverywhereField {
    func snapshot(_ text: FieldText) -> FieldSnapshot {
        FieldSnapshot(
            bundleId: bundleId, appName: appName, windowTitle: windowTitle, role: role, subrole: subrole,
            textBefore: text.before, textAfter: text.after, selectedText: text.selected,
            visibleText: visibleText(), url: url)
    }
}

/// Synthetic key events Bridge posts carry this in `eventSourceUserData`, so
/// its own tap lets them through untouched.
let everywhereEventMarker: Int64 = 0x4252_4447

enum Typist {
    /// Types text into an app as Unicode key events. A line break is
    /// Shift+Return, which adds a line in chat apps instead of sending.
    static func type(_ text: String, pid: pid_t?) {
        let source = CGEventSource(stateID: .hidSystemState)
        let lines = text.components(separatedBy: "\n")
        for (index, line) in lines.enumerated() {
            for piece in EverywhereText.typingPieces(line) {
                let chunk = Array(piece.utf16)
                for down in [true, false] {
                    guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                    event.flags = []
                    event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
                    post(event, pid: pid)
                }
            }
            if index < lines.count - 1 { key(36, flags: .maskShift, pid: pid) }
        }
    }

    static func key(_ code: CGKeyCode, flags: CGEventFlags = [], pid: pid_t?) {
        let source = CGEventSource(stateID: .hidSystemState)
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
            event.flags = flags
            post(event, pid: pid)
        }
    }

    static func post(_ event: CGEvent, pid: pid_t?) {
        event.setIntegerValueField(.eventSourceUserData, value: everywhereEventMarker)
        if let pid { event.postToPid(pid) } else { event.post(tap: .cgSessionEventTap) }
    }
}

/// Which element a suggestion reads, from what Accessibility says about the
/// focused one.
enum FieldChoice: Equatable {
    /// The focused element is itself a text field.
    case focused
    /// The focused page is editable as a whole (Mail's compose): read it
    /// through text markers.
    case page
    /// The caret sits in an editable text element inside the focused page
    /// (`contenteditable`).
    case ancestor
    case none

    /// What holds the caret of a focused page: the nearest editable ancestor of
    /// the element at the caret.
    enum Ancestor: Equatable {
        case thePage, textField, other
    }

    /// `ancestor` is asked only for a page, so other fields cost no extra calls.
    /// A page with no editable ancestor at its caret is read-only: no field.
    static func choose(focusedIsText: Bool, focusedRole: String, ancestor: () -> Ancestor?) -> FieldChoice {
        if focusedIsText { return .focused }
        guard focusedRole == "AXWebArea" else { return .none }
        switch ancestor() {
        case .thePage: return .page
        case .textField: return .ancestor
        case .other, nil: return .none
        }
    }
}

/// Another app's focused field, over Accessibility.
final class AXField: EverywhereField {
    static let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"]
    /// Accessibility calls are IPC into the other app; never wait long on one.
    static let messagingTimeout: Float = 0.25

    let element: AXUIElement
    let pid: pid_t
    let bundleId: String
    let appName: String
    let windowTitle: String
    let role: String
    let subrole: String?
    let url: String?
    private let window: AXUIElement?

    private init(element: AXUIElement, pid: pid_t, app: NSRunningApplication?, window: AXUIElement?, role: String, subrole: String?) {
        self.element = element
        self.pid = pid
        self.bundleId = app?.bundleIdentifier ?? ""
        self.appName = app?.localizedName ?? ""
        self.window = window
        self.windowTitle = window.flatMap { AX.string($0, kAXTitleAttribute) } ?? ""
        self.role = role
        self.subrole = subrole
        self.url = window.flatMap { AX.string($0, kAXDocumentAttribute) }.flatMap { $0.hasPrefix("http") ? $0 : nil }
    }

    /// The focused text field of the app in front, or nil when focus is not in one.
    /// A web page reports itself focused while the caret sits in it: the caret's
    /// editable element is the field then, or the whole page when the page
    /// itself is editable (Mail's compose).
    static func focused() -> EverywhereField? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, messagingTimeout)
        guard let element: AXUIElement = AX.element(system, kAXFocusedUIElementAttribute) else { return nil }
        return field(at: element)
    }

    /// The field for a focused element of another app.
    static func field(at element: AXUIElement) -> EverywhereField? {
        var pid: pid_t = 0
        AXUIElementGetPid(element, &pid)
        guard pid != getpid() else { return nil }
        let role = AX.string(element, kAXRoleAttribute) ?? ""
        var caretAncestor: AXUIElement?
        let choice = FieldChoice.choose(focusedIsText: isText(element, role: role), focusedRole: role) {
            guard let ancestor = AX.editableAncestorAtCaret(in: element) else { return nil }
            caretAncestor = ancestor
            if CFEqual(ancestor, element) { return .thePage }
            return isText(ancestor, role: AX.string(ancestor, kAXRoleAttribute) ?? "") ? .textField : .other
        }
        let app = NSRunningApplication(processIdentifier: pid)
        switch choice {
        case .focused:
            return make(element, pid: pid, app: app)
        case .ancestor:
            return caretAncestor.map { make($0, pid: pid, app: app) }
        case .page:
            return PageField(element: element, pid: pid, app: app, window: window(of: element, pid: pid))
        case .none:
            return nil
        }
    }

    /// A text role, or a selection and a value that can be set.
    static func isText(_ element: AXUIElement, role: String) -> Bool {
        textRoles.contains(role) || (AX.has(element, kAXSelectedTextRangeAttribute) && AX.settable(element, kAXValueAttribute))
    }

    static func window(of element: AXUIElement, pid: pid_t) -> AXUIElement? {
        AX.element(element, kAXWindowAttribute) ?? AX.element(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute)
    }

    private static func make(_ element: AXUIElement, pid: pid_t, app: NSRunningApplication?) -> AXField {
        AXField(
            element: element, pid: pid, app: app, window: window(of: element, pid: pid),
            role: AX.string(element, kAXRoleAttribute) ?? "", subrole: AX.string(element, kAXSubroleAttribute))
    }

    func read() -> FieldText? {
        guard let selection = AX.range(element, kAXSelectedTextRangeAttribute) else { return nil }
        if let length = AX.int(element, kAXNumberOfCharactersAttribute),
           let before = AX.string(element, forRange: NSRange(location: max(0, selection.location - FieldText.beforeLimit), length: min(selection.location, FieldText.beforeLimit))) {
            let selected = selection.length == 0 ? "" : (AX.string(element, forRange: NSRange(location: selection.location, length: min(selection.length, FieldText.selectedLimit))) ?? "")
            let end = selection.location + selection.length
            let after = end >= length ? "" : (AX.string(element, forRange: NSRange(location: end, length: min(length - end, FieldText.afterLimit))) ?? "")
            return FieldText(before: before, selected: selected, after: after, length: length, selection: selection)
        }
        guard let value = AX.string(element, kAXValueAttribute) else { return nil }
        return FieldText.slice(value, selection: selection)
    }

    func fullText(limit: Int) -> String? {
        if let length = AX.int(element, kAXNumberOfCharactersAttribute), length > limit { return nil }
        guard let value = AX.string(element, kAXValueAttribute), (value as NSString).length <= limit else { return nil }
        return value
    }

    func caretRect() -> CGRect? {
        guard let selection = AX.range(element, kAXSelectedTextRangeAttribute) else { return nil }
        // Many apps give no frame for an empty range: measure the character before.
        let candidates = [NSRange(location: selection.location, length: 0), NSRange(location: max(selection.location - 1, 0), length: 1)]
        for (index, range) in candidates.enumerated() {
            guard let rect = AX.bounds(element, range), rect.height > 0, rect.origin != .zero || rect.width > 0 else { continue }
            let caret = index == 0 ? rect : CGRect(x: rect.maxX, y: rect.minY, width: 1, height: rect.height)
            return OverlayGeometry.cocoaRect(fromAX: caret, primaryHeight: AX.primaryHeight)
        }
        // Chromium (Electron apps such as Slack) answers character bounds only
        // for plain inputs. In a rich-text box, try its text markers, then the
        // text run that ends the caret's line.
        if let markers = AX.selectedMarkerRange(element) {
            let start = AXTextMarkerRangeCopyStartMarker(markers)
            let previous = AX.previousMarker(element, before: start).flatMap { AX.bounds(element, from: $0, to: start) }
            if let caret = OverlayGeometry.caret(collapsed: AX.bounds(element, from: start, to: start), previousCharacter: previous) {
                return OverlayGeometry.cocoaRect(fromAX: caret, primaryHeight: AX.primaryHeight)
            }
        }
        guard let run = AX.lastTextRun(in: element), let text = read(),
              let caret = OverlayGeometry.caretAfterRun(frame: run.frame, run: run.text, before: text.before, after: text.after) else { return nil }
        return OverlayGeometry.cocoaRect(fromAX: caret, primaryHeight: AX.primaryHeight)
    }

    func textLeft() -> CGFloat? {
        guard let text = read() else { return nil }
        let before = text.before as NSString
        let newline = before.range(of: "\n", options: .backwards)
        let lineStart = text.selection.location - (newline.location == NSNotFound ? min(before.length, text.selection.location) : before.length - newline.location - 1)
        guard let rect = AX.bounds(element, NSRange(location: max(lineStart, 0), length: 1)), rect.height > 0 else { return frame()?.minX }
        return rect.minX
    }

    func fieldRight() -> CGFloat? { frame()?.maxX }

    private func frame() -> CGRect? {
        guard let position = AX.point(element, kAXPositionAttribute), let size = AX.size(element, kAXSizeAttribute) else { return nil }
        return OverlayGeometry.cocoaRect(fromAX: CGRect(origin: position, size: size), primaryHeight: AX.primaryHeight)
    }

    func visibleText() -> String {
        guard let window else { return "" }
        return AX.visibleText(in: window, skipping: element, limit: 3000)
    }

    func insert(_ text: String) -> Bool {
        let before = read()
        let status = AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFTypeRef)
        if status == .success, let before, let after = read(),
           after.length == before.length - before.selection.length + (text as NSString).length {
            return true
        }
        // The app may ignore the write. If nothing changed, type it instead; if
        // something did, it went in some other way and typing would double it.
        if let before, let after = read(), after.signature != before.signature { return true }
        Typist.type(text, pid: pid)
        return true
    }

    func replace(_ range: NSRange, expected: String?, with text: String) -> Bool {
        if let expected {
            guard AX.string(element, forRange: range) == expected else { return false }
        }
        select(range)
        guard AX.range(element, kAXSelectedTextRangeAttribute) == range else {
            // The app would not take the selection: select all and type, only for the whole field.
            guard range.location == 0, let text0 = read(), range.length == text0.length,
                  let selectAll = KeyboardLayout.current()?.selectAllKey() else { return false }
            Typist.key(selectAll, flags: .maskCommand, pid: pid)
            Typist.type(text, pid: pid)
            return true
        }
        return insert(text)
    }

    func select(_ range: NSRange) {
        var cf = CFRange(location: range.location, length: range.length)
        if let value = AXValueCreate(.cfRange, &cf) {
            AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value)
        }
    }

    func unconfirmed() -> Bool? { AX.unconfirmed(element) }

    func isSame(as other: EverywhereField) -> Bool {
        guard let other = other as? AXField else { return false }
        return CFEqual(element, other.element)
    }
}

/// Accessibility reads, typed.
enum AX {
    static var primaryHeight: CGFloat { NSScreen.screens.first?.frame.height ?? 0 }

    static func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var out: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &out) == .success else { return nil }
        return out
    }

    static func element(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        guard let raw = value(element, attribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return (raw as! AXUIElement)
    }

    static func string(_ element: AXUIElement, _ attribute: String) -> String? {
        value(element, attribute) as? String
    }

    static func int(_ element: AXUIElement, _ attribute: String) -> Int? {
        (value(element, attribute) as? NSNumber)?.intValue
    }

    static func has(_ element: AXUIElement, _ attribute: String) -> Bool {
        value(element, attribute) != nil
    }

    static func settable(_ element: AXUIElement, _ attribute: String) -> Bool {
        var settable: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
    }

    static func range(_ element: AXUIElement, _ attribute: String) -> NSRange? {
        guard let raw = value(element, attribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        guard AXValueGetValue(raw as! AXValue, .cfRange, &range) else { return nil }
        return NSRange(location: range.location, length: range.length)
    }

    /// Whether the element holds an input method's unconfirmed text. An app that
    /// does not list the attribute cannot say.
    static func unconfirmed(_ element: AXUIElement) -> Bool? {
        let attribute = "AXTextInputMarkedRange"
        if let marked = range(element, attribute) { return marked.location != NSNotFound && marked.length > 0 }
        var names: CFArray?
        guard AXUIElementCopyAttributeNames(element, &names) == .success, (names as? [String])?.contains(attribute) == true else { return nil }
        return false
    }

    static func point(_ element: AXUIElement, _ attribute: String) -> CGPoint? {
        guard let raw = value(element, attribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        return AXValueGetValue(raw as! AXValue, .cgPoint, &point) ? point : nil
    }

    static func size(_ element: AXUIElement, _ attribute: String) -> CGSize? {
        guard let raw = value(element, attribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var size = CGSize.zero
        return AXValueGetValue(raw as! AXValue, .cgSize, &size) ? size : nil
    }

    static func parameterized(_ element: AXUIElement, _ attribute: String, _ range: NSRange) -> CFTypeRef? {
        var cf = CFRange(location: range.location, length: range.length)
        guard let parameter = AXValueCreate(.cfRange, &cf) else { return nil }
        var out: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(element, attribute as CFString, parameter, &out) == .success else { return nil }
        return out
    }

    static func string(_ element: AXUIElement, forRange range: NSRange) -> String? {
        if range.length == 0 { return "" }
        return parameterized(element, kAXStringForRangeParameterizedAttribute, range) as? String
    }

    static func bounds(_ element: AXUIElement, _ range: NSRange) -> CGRect? {
        guard let raw = parameterized(element, kAXBoundsForRangeParameterizedAttribute, range), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var rect = CGRect.zero
        return AXValueGetValue(raw as! AXValue, .cgRect, &rect) ? rect : nil
    }

    // MARK: Text markers (WebKit and Chromium pages)

    static func parameterized(_ element: AXUIElement, _ attribute: String, _ parameter: CFTypeRef) -> CFTypeRef? {
        var out: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(element, attribute as CFString, parameter, &out) == .success else { return nil }
        return out
    }

    static func marker(_ raw: CFTypeRef?) -> AXTextMarker? {
        guard let raw, CFGetTypeID(raw) == AXTextMarkerGetTypeID() else { return nil }
        return (raw as! AXTextMarker)
    }

    static func markerRange(_ raw: CFTypeRef?) -> AXTextMarkerRange? {
        guard let raw, CFGetTypeID(raw) == AXTextMarkerRangeGetTypeID() else { return nil }
        return (raw as! AXTextMarkerRange)
    }

    static func selectedMarkerRange(_ element: AXUIElement) -> AXTextMarkerRange? {
        markerRange(value(element, "AXSelectedTextMarkerRange"))
    }

    static func previousMarker(_ element: AXUIElement, before marker: AXTextMarker) -> AXTextMarker? {
        self.marker(parameterized(element, "AXPreviousTextMarkerForTextMarker", marker))
    }

    static func nextMarker(_ element: AXUIElement, after marker: AXTextMarker) -> AXTextMarker? {
        self.marker(parameterized(element, "AXNextTextMarkerForTextMarker", marker))
    }

    static func marker(_ element: AXUIElement, at index: Int) -> AXTextMarker? {
        marker(parameterized(element, "AXTextMarkerForIndex", NSNumber(value: index)))
    }

    static func index(_ element: AXUIElement, of marker: AXTextMarker) -> Int? {
        (parameterized(element, "AXIndexForTextMarker", marker) as? NSNumber)?.intValue
    }

    static func string(_ element: AXUIElement, from start: AXTextMarker, to end: AXTextMarker) -> String? {
        parameterized(element, "AXStringForTextMarkerRange", AXTextMarkerRangeCreate(nil, start, end)) as? String
    }

    static func bounds(_ element: AXUIElement, from start: AXTextMarker, to end: AXTextMarker) -> CGRect? {
        guard let raw = parameterized(element, "AXBoundsForTextMarkerRange", AXTextMarkerRangeCreate(nil, start, end)),
              CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var rect = CGRect.zero
        return AXValueGetValue(raw as! AXValue, .cgRect, &rect) ? rect : nil
    }

    static func lineStart(_ element: AXUIElement, of marker: AXTextMarker) -> AXTextMarker? {
        markerRange(parameterized(element, "AXLineTextMarkerRangeForTextMarker", marker)).map { AXTextMarkerRangeCopyStartMarker($0) }
    }

    /// The nearest editable element holding a page's caret: the page itself
    /// when the whole page is editable, nil when the caret is in read-only text.
    static func editableAncestorAtCaret(in page: AXUIElement) -> AXUIElement? {
        guard let range = selectedMarkerRange(page) else { return nil }
        let start = AXTextMarkerRangeCopyStartMarker(range)
        guard let raw = parameterized(page, "AXUIElementForTextMarker", start), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return element(raw as! AXUIElement, "AXEditableAncestor")
    }

    /// The last run of text inside a field, depth first, with its frame:
    /// where its text ends on screen when nothing reports the caret.
    static func lastTextRun(in field: AXUIElement) -> (text: String, frame: CGRect)? {
        var found: (text: String, frame: CGRect)?
        var visited = 0
        var stack: [(AXUIElement, Int)] = [(field, 0)]
        while let (node, depth) = stack.popLast(), visited < 120 {
            visited += 1
            if string(node, kAXRoleAttribute) == "AXStaticText", let text = string(node, kAXValueAttribute),
               !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               let origin = point(node, kAXPositionAttribute), let size = size(node, kAXSizeAttribute), size.height > 0 {
                found = (text, CGRect(origin: origin, size: size))
            }
            guard depth < 6, let children = value(node, kAXChildrenAttribute) as? [AXUIElement] else { continue }
            for child in children.prefix(60).reversed() { stack.append((child, depth + 1)) }
        }
        return found
    }

    static func focusedWindowTitle(pid: pid_t) -> String? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, AXField.messagingTimeout)
        return element(app, kAXFocusedWindowAttribute).flatMap { string($0, kAXTitleAttribute) }
    }

    /// Static text and other fields' text in a window: what the person is
    /// looking at while they type. Bounded in nodes, depth, characters and
    /// time, and never a password field's.
    static func visibleText(in window: AXUIElement, skipping focused: AXUIElement, limit: Int, nodes: Int = 400, seconds: TimeInterval = 0.06) -> String {
        let deadline = EverywhereMain.clock + seconds
        var pieces: [String] = []
        var total = 0
        var visited = 0
        var stack: [(AXUIElement, Int)] = [(window, 0)]
        while let (node, depth) = stack.popLast(), visited < nodes, total < limit, EverywhereMain.clock < deadline {
            visited += 1
            if CFEqual(node, focused) { continue }
            let role = string(node, kAXRoleAttribute) ?? ""
            if role == "AXSecureTextField" || string(node, kAXSubroleAttribute) == "AXSecureTextField" { continue }
            if role == "AXStaticText" || role == "AXTextArea" || role == "AXTextField" || role == "AXHeading" {
                if let text = string(node, kAXValueAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                    let piece = EverywhereText.head(text, limit - total)
                    pieces.append(piece)
                    total += piece.count + 1
                }
            }
            guard depth < 14, let children = value(node, kAXChildrenAttribute) as? [AXUIElement] else { continue }
            for child in children.prefix(60).reversed() { stack.append((child, depth + 1)) }
        }
        return pieces.joined(separator: "\n")
    }
}
