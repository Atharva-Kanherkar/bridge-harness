import AppKit

/// Key presses and clicks in every app, through a session event tap. Needs
/// Accessibility. Bridge's own synthetic events carry a marker and pass.
final class KeyTap {
    /// A key: return true to swallow it.
    var onKey: (KeyStroke, CGEvent) -> Bool = { _, _ in false }
    var onClick: () -> Void = {}
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?

    static let tabCode: Int64 = 48
    static let escapeCode: Int64 = 53
    /// Return and the keypad's Enter.
    static let enterCodes: Set<Int64> = [36, 76]
    static let spaceCode: Int64 = 49
    /// Delete, forward delete, the arrows, Home, End and the page keys.
    static let editCodes: Set<Int64> = [51, 117, 123, 124, 125, 126, 115, 119, 116, 121]

    /// What a pressed key is to the router.
    static func kind(_ code: Int64) -> KeyStroke.Kind {
        switch code {
        case tabCode: return .tab
        case escapeCode: return .escape
        case spaceCode: return .space
        case _ where enterCodes.contains(code): return .enter
        case _ where editCodes.contains(code): return .edit
        default: return .other
        }
    }
    /// NX_DEVICELALTKEYMASK and NX_DEVICERALTKEYMASK: which Option key is down.
    static let leftOptionBit: UInt64 = 0x20
    static let rightOptionBit: UInt64 = 0x40

    func start() -> Bool {
        if tap != nil { return true }
        let types: [CGEventType] = [.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown]
        let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        guard let port = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
            eventsOfInterest: mask, callback: everywhereTapCallback,
            userInfo: Unmanaged.passUnretained(self).toOpaque()) else { return false }
        let loopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), loopSource, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        tap = port
        source = loopSource
        return true
    }

    func stop() {
        if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let tap { CFMachPortInvalidate(tap) }
        tap = nil
        source = nil
    }

    var running: Bool { tap != nil }

    fileprivate func handle(_ type: CGEventType, _ event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return Unmanaged.passUnretained(event)
        }
        if event.getIntegerValueField(.eventSourceUserData) == everywhereEventMarker {
            return Unmanaged.passUnretained(event)
        }
        switch type {
        case .leftMouseDown, .rightMouseDown:
            onClick()
            return Unmanaged.passUnretained(event)
        case .keyDown, .flagsChanged:
            let stroke = KeyTap.stroke(
                type: type, code: event.getIntegerValueField(.keyboardEventKeycode), flags: event.flags,
                repeated: event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
            return onKey(stroke, event) ? nil : Unmanaged.passUnretained(event)
        default:
            return Unmanaged.passUnretained(event)
        }
    }

    static func stroke(type: CGEventType, code: Int64, flags: CGEventFlags, repeated: Bool = false) -> KeyStroke {
        let kind: KeyStroke.Kind = type == .flagsChanged ? .modifiers : KeyTap.kind(code)
        return KeyStroke(
            kind: kind,
            shift: flags.contains(.maskShift),
            command: flags.contains(.maskCommand),
            option: flags.contains(.maskAlternate),
            control: flags.contains(.maskControl),
            leftOption: flags.rawValue & leftOptionBit != 0,
            rightOption: flags.rawValue & rightOptionBit != 0,
            repeated: repeated)
    }

    /// The same reduction for an AppKit event (the practice field's local monitor).
    static func stroke(_ event: NSEvent) -> KeyStroke {
        let flags = event.modifierFlags
        let kind: KeyStroke.Kind = event.type == .flagsChanged ? .modifiers : KeyTap.kind(Int64(event.keyCode))
        let raw = UInt64(flags.rawValue)
        return KeyStroke(
            kind: kind, shift: flags.contains(.shift), command: flags.contains(.command), option: flags.contains(.option), control: flags.contains(.control),
            leftOption: raw & leftOptionBit != 0, rightOption: raw & rightOptionBit != 0,
            repeated: event.type == .keyDown && event.isARepeat)
    }
}

private func everywhereTapCallback(proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, refcon: UnsafeMutableRawPointer?) -> Unmanaged<CGEvent>? {
    guard let refcon else { return Unmanaged.passUnretained(event) }
    return Unmanaged<KeyTap>.fromOpaque(refcon).takeUnretainedValue().handle(type, event)
}
