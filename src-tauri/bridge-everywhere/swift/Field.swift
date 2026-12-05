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
            var units = Array(line.utf16)
            while !units.isEmpty {
                let chunk = Array(units.prefix(16))
                units.removeFirst(chunk.count)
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
    static func focused() -> AXField? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, messagingTimeout)
        guard let element: AXUIElement = AX.element(system, kAXFocusedUIElementAttribute) else { return nil }
        var pid: pid_t = 0
        AXUIElementGetPid(element, &pid)
        guard pid != getpid() else { return nil }
        let role = AX.string(element, kAXRoleAttribute) ?? ""
        let subrole = AX.string(element, kAXSubroleAttribute)
        let editable = textRoles.contains(role) || (AX.has(element, kAXSelectedTextRangeAttribute) && AX.settable(element, kAXValueAttribute))
        guard editable else { return nil }
        let app = NSRunningApplication(processIdentifier: pid)
        let window: AXUIElement? = AX.element(element, kAXWindowAttribute)
            ?? AX.element(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute)
        return AXField(element: element, pid: pid, app: app, window: window, role: role, subrole: subrole)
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
        return nil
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
            guard range.location == 0, let text0 = read(), range.length == text0.length else { return false }
            Typist.key(0, flags: .maskCommand, pid: pid)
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

    /// Static text and other fields' text in a window: what the person is
    /// looking at while they type. Bounded in nodes, depth, characters and
    /// time, and never a password field's.
    static func visibleText(in window: AXUIElement, skipping focused: AXUIElement, limit: Int) -> String {
        let deadline = EverywhereMain.clock + 0.06
        var pieces: [String] = []
        var total = 0
        var visited = 0
        var stack: [(AXUIElement, Int)] = [(window, 0)]
        while let (node, depth) = stack.popLast(), visited < 400, total < limit, EverywhereMain.clock < deadline {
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
