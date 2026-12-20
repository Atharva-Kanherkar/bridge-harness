import Foundation

struct EverywhereLastTry: Codable, Equatable {
    enum Outcome: String, Codable {
        case suggested
        case nothingToSuggest = "nothing_to_suggest"
        case noField = "no_field"
        case noCaret = "no_caret"
        case notRead = "not_read"
        case error
    }

    static let detailLimit = 300

    var app: String
    var outcome: Outcome
    var detail: String?
    var atMs: Int64

    init(app: String, outcome: Outcome, detail: String? = nil, at date: Date) {
        self.app = app.isEmpty ? "Unknown app" : app
        self.outcome = outcome
        self.detail = detail.map { EverywhereText.head($0, Self.detailLimit) }
        self.atMs = Int64((date.timeIntervalSince1970 * 1000).rounded())
    }

    var json: Data? { try? JSONEncoder().encode(self) }

    static func missingFieldOutcome(appReadable: Bool, windowReadable: () -> Bool) -> Outcome {
        guard appReadable, windowReadable() else { return .notRead }
        return .noField
    }
}
