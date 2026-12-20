import Foundation

public struct BridgeActivityAttributes: Codable, Hashable, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var updatedAt: Int
        public var running: Int
        public var waiting: Int
        public var limits: [Limit]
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

        public static let empty = ContentState(updatedAt: 0, running: 0, waiting: 0, limits: [], headline: nil)

        public var tightest: Limit? {
            limits.max { $0.used < $1.used }
        }
    }

    public var title: String

    public init(title: String = "Bridge") {
        self.title = title
    }
}

public struct Limit: Codable, Hashable, Sendable, Identifiable {
    public var provider: String
    public var label: String
    public var window: String
    public var used: Int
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

    public func resetText(now: Date) -> String? {
        guard let resetsAt else { return nil }
        let seconds = resetsAt - Int(now.timeIntervalSince1970)
        guard seconds > 0 else { return nil }
        return "resets in \(Duration.short(seconds))"
    }
}

public struct Headline: Codable, Hashable, Sendable {
    public var kind: String
    public var title: String
    public var at: Int

    public init(kind: String, title: String, at: Int) {
        self.kind = kind
        self.title = title
        self.at = at
    }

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
