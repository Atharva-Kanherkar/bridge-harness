import Foundation

/// One key event, reduced to what the router decides on.
struct KeyStroke: Equatable {
    enum Kind: Equatable {
        case tab
        case escape
        case enter
        case space
        /// Moves the caret or deletes: it types nothing.
        case edit
        case other
        /// Only modifier keys changed (flagsChanged).
        case modifiers
    }

    var kind: Kind
    var shift = false
    var command = false
    var option = false
    var control = false
    /// Which Option keys are down, from the device flag bits. Only Appshots asks.
    var leftOption = false
    var rightOption = false
    /// The key is being held down: macOS sends it again and again.
    var repeated = false

    var modified: Bool { command || option || control }

    /// This key while a word is unconfirmed: Tab and Esc are the input
    /// method's, so Everywhere sees them as typing.
    var asTyping: KeyStroke {
        var typing = self
        if kind == .tab || kind == .escape { typing.kind = .other }
        return typing
    }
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
    /// Tab this soon after the last phrase was meant for a phrase that is gone.
    static let spareTabWindow: TimeInterval = 0.5

    var tabTwiceEnabled = true
    var askEnabled = true
    private(set) var heldTabAt: TimeInterval?
    private(set) var askArmedAt: TimeInterval?
    private(set) var undoUntil: TimeInterval?
    private(set) var spareTabUntil: TimeInterval?
    /// The last press, when it was swallowed for good: its repeats are too.
    private var answered: KeyStroke.Kind?

    mutating func key(_ stroke: KeyStroke, suggestionShowing: Bool, now: TimeInterval) -> RouterResult {
        if stroke.kind == .modifiers { return modifiers(stroke, now: now) }
        if stroke.repeated && (stroke.kind == .tab || stroke.kind == .escape) {
            return RouterResult(consume: answered == stroke.kind || (stroke.kind == .tab && heldTabAt != nil), effects: [])
        }
        let result = press(stroke, suggestionShowing: suggestionShowing, now: now)
        answered = result.consume && !result.effects.contains(.holdTab) && !result.effects.contains(.replay) ? stroke.kind : nil
        return result
    }

    private mutating func press(_ stroke: KeyStroke, suggestionShowing: Bool, now: TimeInterval) -> RouterResult {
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
        if let until = spareTabUntil {
            if stroke.kind == .tab && !stroke.modified && now < until { return RouterResult(consume: true, effects: effects) }
            spareTabUntil = nil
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

    /// The last piece of a suggestion went in.
    mutating func suggestionTaken(now: TimeInterval) {
        spareTabUntil = now + Self.spareTabWindow
    }

    /// A click or another app in front: what the last keys meant no longer
    /// applies there.
    mutating func movedOn() {
        heldTabAt = nil
        undoUntil = nil
        spareTabUntil = nil
    }

    var undoOpen: Bool { undoUntil != nil }

    mutating func reset() {
        movedOn()
        askArmedAt = nil
        answered = nil
    }
}

/// Appshots' shortcut: left ⌥ and right ⌥ held together and nothing else,
/// firing once when both are released. Any other key, modifier or click
/// while an Option is down cancels it until both are up. It never swallows a
/// key: the app in front sees ordinary Option presses.
struct AppshotKeys {
    enum State: Equatable {
        case idle
        /// One Option is down.
        case one
        /// Both were down together and nothing else came between.
        case both
        /// Something else came between; wait for every Option to be up.
        case cancelled
    }

    private(set) var state: State = .idle

    /// A key event; returns true when this one fires the appshot.
    mutating func key(_ stroke: KeyStroke) -> Bool {
        guard stroke.kind == .modifiers else {
            if state != .idle { state = .cancelled }
            return false
        }
        let anyDown = stroke.leftOption || stroke.rightOption
        if !anyDown {
            let fire = state == .both && !stroke.command && !stroke.shift && !stroke.control
            state = .idle
            return fire
        }
        if stroke.command || stroke.shift || stroke.control {
            state = .cancelled
            return false
        }
        switch state {
        case .cancelled:
            break
        case .both:
            // One released first: the other's release fires.
            break
        case .idle, .one:
            state = stroke.leftOption && stroke.rightOption ? .both : .one
        }
        return false
    }

    /// A click while an Option is down was a ⌥-click, not an appshot.
    mutating func click() {
        if state != .idle { state = .cancelled }
    }

    mutating func reset() {
        state = .idle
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
