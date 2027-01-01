import Carbon
import Foundation

/// A keyboard layout, asked which key types a letter. Key codes name places
/// on the keyboard, not letters: code 0 is A on a US keyboard and Q on a
/// French one, where ⌘ with it quits the app. Main thread only.
struct KeyboardLayout {
    private let data: Data

    /// The layout in use, or the one under the input method in use.
    static func current() -> KeyboardLayout? {
        KeyboardLayout(TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue())
    }

    /// An installed layout by its identifier, such as "com.apple.keylayout.French".
    static func named(_ id: String) -> KeyboardLayout? {
        let filter = [kTISPropertyInputSourceID as String: id] as CFDictionary
        let found = TISCreateInputSourceList(filter, true)?.takeRetainedValue() as? [TISInputSource]
        return KeyboardLayout(found?.first)
    }

    private init?(_ source: TISInputSource?) {
        guard let source, let layout = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
        data = Unmanaged<CFData>.fromOpaque(layout).takeUnretainedValue() as Data
    }

    /// The key that is ⌘A here, or nil when no key is.
    func selectAllKey() -> CGKeyCode? {
        (0..<128).first { character($0) == "a" }
    }

    /// What a key types while ⌘ is down. Layouts may change with ⌘: Dvorak has
    /// a variant that turns to QWERTY, and Cyrillic ones turn to Latin.
    private func character(_ code: CGKeyCode) -> String? {
        data.withUnsafeBytes { bytes -> String? in
            guard let layout = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return nil }
            var deadKeys: UInt32 = 0
            var length = 0
            var units = [UniChar](repeating: 0, count: 4)
            let status = UCKeyTranslate(
                layout, code, UInt16(kUCKeyActionDown), UInt32(cmdKey >> 8), UInt32(LMGetKbdType()),
                OptionBits(kUCKeyTranslateNoDeadKeysMask), &deadKeys, units.count, &length, &units)
            return status == noErr && length > 0 ? String(utf16CodeUnits: units, count: length) : nil
        }
    }
}
