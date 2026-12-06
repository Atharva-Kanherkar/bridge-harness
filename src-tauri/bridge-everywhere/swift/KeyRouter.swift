import Foundation

/// One key event, reduced to what the router decides on.
struct KeyStroke: Equatable {
    enum Kind: Equatable {
        case tab
        case escape
        case other
        /// Only modifier keys changed (flagsChanged).
        case modifiers
    }

    var kind: Kind
    var shift = false
    var command = false
    var option = false
    var control = false

    var modified: Bool { command || option || control }
}

enum RouterEffect: Equatable {
    /// Tab: insert the next phrase.
    case acceptPhrase
    /// Shift+Tab: insert the next word.
    case acceptWord
    /// Esc: hide, and stay quiet until the text changes.
    case dismiss
    /// Typing over the suggestion, or a modified Tab: hide it.
    case hide
    /// The first Tab is held for the double-Tab window; arm a timer.
    case holdTab
    /// The held Tab goes through after all.
    case resendTab
    /// Re-send the current key after the held Tab, keeping the typed order.
    case replay
    /// Two Tabs: write, expand or rewrite.
    case tabTwice
    /// Esc soon after Tab twice: put the original text back.
    case undo
    /// ⌥⌘ went down alone; arm a timer.
    case armAsk
    case cancelAsk
    case openAsk
}

struct RouterResult: Equatable {
    /// Swallow the key: the app never sees it.
    var consume: Bool
    var effects: [RouterEffect]
}

/// The keys Everywhere answers, as a state machine over key events and a
/// clock. AppKit-free, so every transition is pinned by the native tests; the
/// event tap (other apps) and the practice field's local monitor both feed it.
struct KeyRouter {
    /// A second Tab within this long makes Tab twice.
    static let doubleTabWindow: TimeInterval = 0.35
    /// ⌥⌘ held alone this long opens Ask.
    static let askHold: TimeInterval = 0.35
    /// Esc within this long after Tab twice restores the original.
    static let undoWindow: TimeInterval = 5

    var tabTwiceEnabled = true
    var askEnabled = true
    private(set) var heldTabAt: TimeInterval?
    private(set) var askArmedAt: TimeInterval?
    private(set) var undoUntil: TimeInterval?

    mutating func key(_ stroke: KeyStroke, suggestionShowing: Bool, now: TimeInterval) -> RouterResult {
        if stroke.kind == .modifiers { return modifiers(stroke, now: now) }
        var effects: [RouterEffect] = []
        // A key pressed with ⌥⌘ down was a shortcut, not Ask.
        if askArmedAt != nil {
            askArmedAt = nil
            effects.append(.cancelAsk)
        }
        let plainTab = stroke.kind == .tab && !stroke.modified && !stroke.shift
        if heldTabAt != nil {
            heldTabAt = nil
            if plainTab { return RouterResult(consume: true, effects: effects + [.tabTwice]) }
            return RouterResult(consume: true, effects: effects + [.resendTab, .replay])
        }
        if suggestionShowing {
            switch stroke.kind {
            case .tab where !stroke.modified:
                return RouterResult(consume: true, effects: effects + [stroke.shift ? .acceptWord : .acceptPhrase])
            case .escape where !stroke.modified:
                return RouterResult(consume: true, effects: effects + [.dismiss])
            default:
                return RouterResult(consume: false, effects: effects + [.hide])
            }
        }
        if stroke.kind == .escape && !stroke.modified, let until = undoUntil, now <= until {
            undoUntil = nil
            return RouterResult(consume: true, effects: effects + [.undo])
        }
        if plainTab && tabTwiceEnabled {
            heldTabAt = now
            undoUntil = nil
            return RouterResult(consume: true, effects: effects + [.holdTab])
        }
        // Anything typed after Tab twice is the person's own edit: Esc no longer undoes.
        undoUntil = nil
        return RouterResult(consume: false, effects: effects)
    }

    private mutating func modifiers(_ stroke: KeyStroke, now: TimeInterval) -> RouterResult {
        let chord = stroke.option && stroke.command && !stroke.shift && !stroke.control
        if chord && askEnabled {
            if askArmedAt == nil {
                askArmedAt = now
                return RouterResult(consume: false, effects: [.armAsk])
            }
            return RouterResult(consume: false, effects: [])
        }
        if askArmedAt != nil {
            askArmedAt = nil
            return RouterResult(consume: false, effects: [.cancelAsk])
        }
        return RouterResult(consume: false, effects: [])
    }

    /// Timers: a held Tab that saw no second Tab is re-sent; a ⌥⌘ still held opens Ask.
    mutating func tick(now: TimeInterval) -> [RouterEffect] {
        var effects: [RouterEffect] = []
        if let held = heldTabAt, now - held >= Self.doubleTabWindow {
            heldTabAt = nil
            effects.append(.resendTab)
        }
        if let armed = askArmedAt, now - armed >= Self.askHold {
            askArmedAt = nil
            effects.append(.openAsk)
        }
        if let until = undoUntil, now > until { undoUntil = nil }
        return effects
    }

    /// Tab twice put text in the field: Esc may take it back for a while.
    mutating func tabTwiceInserted(now: TimeInterval) {
        undoUntil = now + Self.undoWindow
    }

    var undoOpen: Bool { undoUntil != nil }

    mutating func reset() {
        heldTabAt = nil
        askArmedAt = nil
        undoUntil = nil
    }
}

enum EverywhereMode: String, Codable {
    case `continue`
    case write
    case expand
    case rewrite

    /// Tab twice: a selection is rewritten, an empty field gets a reply, and
    /// anything else is rough notes to expand.
    static func tabTwice(text: String, selected: String) -> EverywhereMode {
        if !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .rewrite }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .write }
        return .expand
    }
}
