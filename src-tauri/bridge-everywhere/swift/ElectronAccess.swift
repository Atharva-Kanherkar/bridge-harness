import AppKit
import ApplicationServices

struct ElectronAccess {
    static let framework = "Contents/Frameworks/Electron Framework.framework"

    static func isElectron(bundleURL: URL?, exists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }) -> Bool {
        guard let bundleURL else { return false }
        return exists(bundleURL.appendingPathComponent(framework).path)
    }

    private(set) var asked: Set<pid_t> = []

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

    mutating func forget(_ pid: pid_t) {
        asked.remove(pid)
    }

    static func enable(_ pid: pid_t) -> Bool {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, AXField.messagingTimeout)
        return AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
    }
}
