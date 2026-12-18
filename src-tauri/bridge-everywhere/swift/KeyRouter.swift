import Foundation

struct KeyStroke: Equatable {
    enum Kind: Equatable {
        case tab
        case escape
        case other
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
    case acceptPhrase
    case acceptWord
    case dismiss
    case hide
    case holdTab
    case resendTab
    case replay
    case tabTwice
    case undo
    case armAsk
    case cancelAsk
    case openAsk
}

struct RouterResult: Equatable {
    var consume: Bool
    var effects: [RouterEffect]
}

struct KeyRouter {
    static let doubleTabWindow: TimeInterval = 0.35
    static let askHold: TimeInterval = 0.35
    static let undoWindow: TimeInterval = 5

    var tabTwiceEnabled = true
    var askEnabled = true
    private(set) var heldTabAt: TimeInterval?
    private(set) var askArmedAt: TimeInterval?
    private(set) var undoUntil: TimeInterval?

    mutating func key(_ stroke: KeyStroke, suggestionShowing: Bool, now: TimeInterval) -> RouterResult {
        if stroke.kind == .modifiers { return modifiers(stroke, now: now) }
        var effects: [RouterEffect] = []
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

    static func tabTwice(text: String, selected: String) -> EverywhereMode {
        if !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .rewrite }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .write }
        return .expand
    }
}
