import AppKit
import ApplicationServices

/// Electron apps (Slack, Discord, Notion and others) build their pages'
/// accessibility tree only when an assistive app sets `AXManualAccessibility`
/// on them, as Electron documents; until then Everywhere finds no text field in
/// them. Chromium turns the tree on about two seconds after the last such
/// request, so each process is asked once: asking again would delay it.
struct ElectronAccess {
    static let framework = "Contents/Frameworks/Electron Framework.framework"

    static func isElectron(bundleURL: URL?, exists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }) -> Bool {
        guard let bundleURL else { return false }
        return exists(bundleURL.appendingPathComponent(framework).path)
    }

    private(set) var asked: Set<pid_t> = []

    /// Ask this process now? Only an Electron app Everywhere may read, never
    /// Bridge itself, and never the same process twice once it accepts.
    mutating func ask(
        pid: pid_t,
        readable: Bool,
        electron: @autoclosure () -> Bool,
        own: pid_t = getpid(),
        enable: (pid_t) -> Bool = ElectronAccess.enable
    ) -> Bool {
        guard pid != own, readable, !asked.contains(pid), electron() else { return false }
        guard enable(pid) else { return false }
        asked.insert(pid)
        return true
    }

    /// A process that quit: its number may come back as another app.
    mutating func forget(_ pid: pid_t) {
        asked.remove(pid)
    }

    static func enable(_ pid: pid_t) -> Bool {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, AXField.messagingTimeout)
        return AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
    }
}
