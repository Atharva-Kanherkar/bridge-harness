import Foundation

/// The native layer's last try to help in another app (or the practice
/// field), for Settings: why nothing appeared. The app's name and what
/// happened; never any draft text.
struct EverywhereLastTry: Codable, Equatable {
    enum Outcome: String, Codable {
        case suggested
        case nothingToSuggest = "nothing_to_suggest"
        case noField = "no_field"
        case noCaret = "no_caret"
        case notRead = "not_read"
        /// An input method's text is not confirmed yet.
        case composing
        case error
    }

    /// An error's message is cut to this many characters.
    static let detailLimit = 300

    var app: String
    var outcome: Outcome
    var detail: String?
    /// Milliseconds since 1970.
    var atMs: Int64

    init(app: String, outcome: Outcome, detail: String? = nil, at date: Date) {
        self.app = app.isEmpty ? "Unknown app" : app
        self.outcome = outcome
        self.detail = detail.map { EverywhereText.head($0, Self.detailLimit) }
        self.atMs = Int64((date.timeIntervalSince1970 * 1000).rounded())
    }

    var json: Data? { try? JSONEncoder().encode(self) }

    /// When no text field is focused in another app: report `notRead` if
    /// Everywhere does not read the app or its focused window, without even
    /// querying the window when the app itself is off or skipped.
    static func missingFieldOutcome(appReadable: Bool, windowReadable: () -> Bool) -> Outcome {
        guard appReadable, windowReadable() else { return .notRead }
        return .noField
    }
}
