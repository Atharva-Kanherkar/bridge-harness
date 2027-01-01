import Carbon
import Foundation

/// The input source in use, as far as composing goes. A Japanese, Chinese or
/// Korean input method holds what is typed as unconfirmed text until the
/// person picks the characters; a plain keyboard layout does not.
struct InputMethod: Equatable {
    /// Typed keys make unconfirmed text first.
    var composes = false
    /// Space picks the next candidate instead of confirming.
    var spaceChooses = false

    static let off = InputMethod()

    /// Main thread only.
    static func current() -> InputMethod {
        InputMethod(TISCopyCurrentKeyboardInputSource()?.takeRetainedValue())
    }

    /// An installed input source by its identifier.
    static func named(_ id: String) -> InputMethod? {
        let filter = [kTISPropertyInputSourceID as String: id] as CFDictionary
        let found = TISCreateInputSourceList(filter, true)?.takeRetainedValue() as? [TISInputSource]
        return found?.first.map { InputMethod($0) }
    }

    private init(composes: Bool = false, spaceChooses: Bool = false) {
        self.composes = composes
        self.spaceChooses = spaceChooses
    }

    private init(_ source: TISInputSource?) {
        func property(_ key: CFString) -> AnyObject? {
            source.flatMap { TISGetInputSourceProperty($0, key) }.map { Unmanaged<AnyObject>.fromOpaque($0).takeUnretainedValue() }
        }
        let type = property(kTISPropertyInputSourceType) as? String
        let method = type == kTISTypeKeyboardInputMode as String || type == kTISTypeKeyboardInputMethodWithoutModes as String
        // An input method's Latin letters mode types straight into the field.
        composes = method && property(kTISPropertyInputModeID) as? String != "com.apple.inputmethod.Roman"
        let language = (property(kTISPropertyInputSourceLanguages) as? [String])?.first ?? ""
        spaceChooses = composes && ["ja", "zh", "yue"].contains { language.hasPrefix($0) }
    }
}

/// Calls back when the person changes the input source. AppKit holds such
/// notices back while an app is in the background, which is where Bridge is
/// when someone types in another app, so this asks for them at once.
final class InputSourceWatch: NSObject {
    private let changed: () -> Void

    init(name: String = kTISNotifySelectedKeyboardInputSourceChanged as String, changed: @escaping () -> Void) {
        self.changed = changed
        super.init()
        DistributedNotificationCenter.default().addObserver(
            self, selector: #selector(sourceChanged(_:)), name: Notification.Name(name), object: nil,
            suspensionBehavior: .deliverImmediately)
    }

    deinit {
        DistributedNotificationCenter.default().removeObserver(self)
    }

    @objc private func sourceChanged(_ note: Notification) { changed() }
}

/// Whether a word is still unconfirmed, judged from the keys alone: Chromium
/// apps such as Slack do not say. When unsure it stays open, because a key
/// taken in the middle of a word breaks it.
struct Composition {
    private(set) var method = InputMethod.off
    private(set) var open = false

    /// One key. Returns whether it belongs to an open word.
    mutating func key(_ stroke: KeyStroke) -> Bool {
        guard method.composes, stroke.kind != .modifiers, !stroke.command, !stroke.control else { return false }
        let belongs = open
        switch stroke.kind {
        case .enter:
            open = false
        case .space where !method.spaceChooses:
            open = false
        case .other:
            open = true
        case .tab, .escape, .space, .edit, .modifiers:
            break
        }
        return belongs
    }

    /// Changing the input source confirms what was open.
    mutating func use(_ next: InputMethod) {
        method = next
        open = false
    }

    /// A click, another app in front, or a field that says nothing is unconfirmed.
    mutating func confirmed() {
        open = false
    }
}
