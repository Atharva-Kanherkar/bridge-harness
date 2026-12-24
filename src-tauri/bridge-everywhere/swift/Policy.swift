import Foundation

/// The lists core compiles (`bridge_core::everywhere::policy::compiled`), as
/// they arrive in the settings snapshot.
struct EverywherePolicy: Codable, Equatable {
    var hardSkippedBundles: [String]
    var defaultOffBundles: [String]
    var defaultOffPrefixes: [String]
    var privateWindowPatterns: [String]
}

struct EverywhereAppRule: Codable, Equatable {
    var bundleId: String
    var name: String
    var access: String
}

/// The settings fields the native layer acts on. Others are ignored.
struct EverywhereNativeSettings: Codable, Equatable {
    var enabled: Bool
    var tabTwice: Bool
    var askEnabled: Bool
    var askIncludeFrontApp: Bool
    var hideFromScreenShare: Bool
    var captureLevel: String
    var defaultAccess: String
    var pauseMs: Int
    var paused: Bool
    var pausedUntil: String?
    var showEdgeHandle: Bool
    var apps: [EverywhereAppRule]
    /// Both Option keys attach the front app's window to a chat. A host older
    /// than protocol 1.143 omits it: off.
    var appshots: Bool?
}

/// What Everywhere may do in an app. `skip` can never be changed by a setting.
enum EverywhereAccess: String, Codable {
    case off
    case suggest
    case remember
    case skip

    var readable: Bool { self == .suggest || self == .remember }
}

/// The settings snapshot as the host sends it, and the same decisions core
/// makes, in the same order: a password field, a password manager or a private
/// window is skipped whatever the settings say; then the person's rule; then
/// the off-by-default category (terminals, editors, Bridge); then the default.
/// Core checks again on every call; this copy keeps text from being read at all.
struct EverywhereConfig: Codable, Equatable {
    static let bridgeBundle = "dev.bridge.deck"
    /// The practice field in Bridge's own window. Always readable while Everywhere is on.
    static let practiceBundle = "dev.bridge.deck.practice"

    var settings: EverywhereNativeSettings
    var policy: EverywherePolicy

    func access(bundleId: String, windowTitle: String, role: String, subrole: String?) -> EverywhereAccess {
        if role == "AXSecureTextField" || subrole == "AXSecureTextField" { return .skip }
        let bundle = bundleId.trimmingCharacters(in: .whitespaces)
        if bundle.caseInsensitiveCompare(Self.practiceBundle) == .orderedSame { return .suggest }
        if policy.hardSkippedBundles.contains(where: { $0.caseInsensitiveCompare(bundle) == .orderedSame }) { return .skip }
        if isPrivateWindow(windowTitle) { return .skip }
        if let rule = settings.apps.first(where: { $0.bundleId.trimmingCharacters(in: .whitespaces).caseInsensitiveCompare(bundle) == .orderedSame }) {
            return EverywhereAccess(rawValue: rule.access) ?? .off
        }
        let lower = bundle.lowercased()
        if lower == Self.bridgeBundle
            || policy.defaultOffBundles.contains(where: { $0.lowercased() == lower })
            || policy.defaultOffPrefixes.contains(where: { lower.hasPrefix($0.lowercased()) }) {
            return .off
        }
        return EverywhereAccess(rawValue: settings.defaultAccess) ?? .off
    }

    func isPrivateWindow(_ title: String) -> Bool {
        let lower = title.lowercased()
        return policy.privateWindowPatterns.contains { lower.contains($0.lowercased()) }
    }

    /// Why an appshot of this window is refused, or nil when it may be taken.
    /// Only what Everywhere skips whatever the settings say: an appshot is a
    /// deliberate press, so the off-by-default list does not apply.
    func appshotRefusal(bundleId: String, windowTitle: String) -> String? {
        let bundle = bundleId.trimmingCharacters(in: .whitespaces)
        if bundle.isEmpty { return "That window has no app Bridge can name." }
        if policy.hardSkippedBundles.contains(where: { $0.caseInsensitiveCompare(bundle) == .orderedSame }) { return "Bridge never captures a password manager." }
        if isPrivateWindow(windowTitle) { return "Bridge never captures a private window." }
        return nil
    }

    /// May an app that hides its text until asked (Electron) be asked for it?
    /// Appshots reads any window it may capture, with Everywhere off or on.
    func mayAskForText(bundleId: String, everywhereActive: Bool) -> Bool {
        if everywhereActive, access(bundleId: bundleId, windowTitle: "", role: "", subrole: nil).readable { return true }
        return appshotsOn && appshotRefusal(bundleId: bundleId, windowTitle: "") == nil
    }

    var appshotsOn: Bool { settings.appshots == true }

    /// May text from an app with this access be kept (activity text, samples)?
    func remembersText(_ access: EverywhereAccess) -> Bool {
        switch settings.captureLevel {
        case "shared": return access == .remember
        case "everything": return access.readable
        default: return false
        }
    }

    func pausedNow(_ now: Date) -> Bool {
        guard settings.paused else { return false }
        guard let until = settings.pausedUntil, let end = Self.parseDate(until) else { return true }
        return end > now
    }

    /// On and not paused. Watching other apps also needs Accessibility.
    func active(_ now: Date) -> Bool { settings.enabled && !pausedNow(now) }

    static func parseDate(_ text: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: text) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: text)
    }

    static func decode(_ data: Data) -> EverywhereConfig? {
        try? JSONDecoder().decode(EverywhereConfig.self, from: data)
    }
}
