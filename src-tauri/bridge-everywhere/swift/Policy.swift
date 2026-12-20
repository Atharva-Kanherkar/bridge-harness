import Foundation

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
}

enum EverywhereAccess: String, Codable {
    case off
    case suggest
    case remember
    case skip

    var readable: Bool { self == .suggest || self == .remember }
}

struct EverywhereConfig: Codable, Equatable {
    static let bridgeBundle = "dev.bridge.deck"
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
