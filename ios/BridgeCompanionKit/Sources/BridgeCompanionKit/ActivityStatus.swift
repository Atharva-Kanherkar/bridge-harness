import Foundation

/// The Live Activity Bridge Cloud starts and updates. Its type name is part
/// of the push contract: the cloud's push-to-start payload names it in
/// `attributes-type`, so renaming it breaks remote start.
public struct BridgeActivityAttributes: Codable, Hashable, Sendable {
    /// What the activity shows. The cloud sends the Mac's status as
    /// `content-state` in exactly these snake_case keys
    /// (`cloud/src/companion.ts`, `bridge-core/src/companion/status.rs`).
    public struct ContentState: Codable, Hashable, Sendable {
        /// Unix seconds, from the Mac.
        public var updatedAt: Int
        /// Chats working now.
        public var running: Int
        /// Chats waiting on you.
        public var waiting: Int
        /// The fullest window of each provider, the Mac's favorites first.
        public var limits: [Limit]
        /// The newest thing still waiting on you.
        public var headline: Headline?

        enum CodingKeys: String, CodingKey {
            case updatedAt = "updated_at"
            case running, waiting, limits, headline
        }

        public init(updatedAt: Int, running: Int, waiting: Int, limits: [Limit], headline: Headline?) {
            self.updatedAt = updatedAt
            self.running = running
            self.waiting = waiting
            self.limits = limits
            self.headline = headline
        }

        /// What to show before the Mac has said anything.
        public static let empty = ContentState(updatedAt: 0, running: 0, waiting: 0, limits: [], headline: nil)

        /// The limit closest to running out: the one the compact island shows.
        public var tightest: Limit? {
            limits.max { $0.used < $1.used }
        }
    }

    /// Fixed at start. The cloud sends `{"title": "Bridge"}`.
    public var title: String

    public init(title: String = "Bridge") {
        self.title = title
    }
}

public struct Limit: Codable, Hashable, Sendable, Identifiable {
    /// `claude`, `codex`, `cursor`, `opencode`, `antigravity`.
    public var provider: String
    /// `Claude`, `Codex`, …
    public var label: String
    /// The window's name, such as `5-hour` or `Weekly`.
    public var window: String
    /// Whole percent used, 0 to 100.
    public var used: Int
    /// Unix seconds, when known.
    public var resetsAt: Int?

    public var id: String { provider }

    enum CodingKeys: String, CodingKey {
        case provider, label, window, used
        case resetsAt = "resets_at"
    }

    public init(provider: String, label: String, window: String, used: Int, resetsAt: Int?) {
        self.provider = provider
        self.label = label
        self.window = window
        self.used = used
        self.resetsAt = resetsAt
    }

    public var fraction: Double { Double(min(max(used, 0), 100)) / 100 }

    public var level: Level {
        switch used {
        case ..<70: .comfortable
        case ..<90: .tight
        default: .critical
        }
    }

    public enum Level: Sendable {
        case comfortable, tight, critical
    }

    /// `resets in 2h 14m`, or nil without a known reset in the future.
    public func resetText(now: Date) -> String? {
        guard let resetsAt else { return nil }
        let seconds = resetsAt - Int(now.timeIntervalSince1970)
        guard seconds > 0 else { return nil }
        return "resets in \(Duration.short(seconds))"
    }
}

public struct Headline: Codable, Hashable, Sendable {
    /// `needs_you`, `posted`, `failed`, `finished`, `escalation`.
    public var kind: String
    public var title: String
    /// Unix seconds.
    public var at: Int

    public init(kind: String, title: String, at: Int) {
        self.kind = kind
        self.title = title
        self.at = at
    }

    /// A word for the kind, for a glance.
    public var label: String {
        switch kind {
        case "needs_you": "Needs you"
        case "posted": "Asks for you"
        case "failed": "Failed"
        case "finished": "Done"
        case "escalation": "Waiting"
        default: "Bridge"
        }
    }

    public var needsAction: Bool { kind == "needs_you" || kind == "posted" || kind == "escalation" }
}

public enum Duration {
    /// `45s`, `12m`, `2h 14m`, `3d 4h`.
    public static func short(_ seconds: Int) -> String {
        let seconds = max(seconds, 0)
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return minutes % 60 == 0 ? "\(hours)h" : "\(hours)h \(minutes % 60)m" }
        let days = hours / 24
        return hours % 24 == 0 ? "\(days)d" : "\(days)d \(hours % 24)h"
    }
}
