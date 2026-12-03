import Foundation
import Testing
@testable import BridgeCompanionKit

/// What `cloud/src/companion.ts` sends as `content-state`, verbatim.
let cloudStatus = """
{"updated_at":1764750000,"running":2,"waiting":1,
 "limits":[{"provider":"claude","label":"Claude","window":"5-hour","used":82,"resets_at":1764758000},
           {"provider":"codex","label":"Codex","window":"Weekly","used":41,"resets_at":null}],
 "headline":{"kind":"needs_you","title":"Approve the migration","at":1764749900}}
"""

@Test func decodesTheCloudContentState() throws {
    let state = try JSONDecoder().decode(BridgeActivityAttributes.ContentState.self, from: Data(cloudStatus.utf8))
    #expect(state.updatedAt == 1764750000)
    #expect(state.running == 2)
    #expect(state.waiting == 1)
    #expect(state.limits.map(\.provider) == ["claude", "codex"])
    #expect(state.limits[1].resetsAt == nil)
    #expect(state.headline == Headline(kind: "needs_you", title: "Approve the migration", at: 1764749900))
    #expect(state.tightest?.provider == "claude")
}

@Test func roundTripsInTheSameKeys() throws {
    let state = try JSONDecoder().decode(BridgeActivityAttributes.ContentState.self, from: Data(cloudStatus.utf8))
    let encoded = try JSONEncoder().encode(state)
    let keys = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any]).keys
    #expect(Set(keys) == ["updated_at", "running", "waiting", "limits", "headline"])
    #expect(try JSONDecoder().decode(BridgeActivityAttributes.ContentState.self, from: encoded) == state)
}

@Test func decodesWithoutAHeadline() throws {
    let json = #"{"updated_at":1,"running":0,"waiting":0,"limits":[],"headline":null}"#
    let state = try JSONDecoder().decode(BridgeActivityAttributes.ContentState.self, from: Data(json.utf8))
    #expect(state.headline == nil)
    #expect(state.tightest == nil)
}

@Test func theAttributesAreWhatPushToStartSends() throws {
    let attributes = try JSONDecoder().decode(BridgeActivityAttributes.self, from: Data(#"{"title":"Bridge"}"#.utf8))
    #expect(attributes == BridgeActivityAttributes())
}

@Test(arguments: [(0, Limit.Level.comfortable), (69, .comfortable), (70, .tight), (89, .tight), (90, .critical), (100, .critical)])
func levels(used: Int, level: Limit.Level) {
    #expect(Limit(provider: "claude", label: "Claude", window: "5-hour", used: used, resetsAt: nil).level == level)
}

@Test func fractionIsClamped() {
    #expect(Limit(provider: "a", label: "A", window: "w", used: 140, resetsAt: nil).fraction == 1)
    #expect(Limit(provider: "a", label: "A", window: "w", used: -3, resetsAt: nil).fraction == 0)
}

@Test func resetText() {
    let now = Date(timeIntervalSince1970: 1_000_000)
    let limit = Limit(provider: "a", label: "A", window: "w", used: 50, resetsAt: 1_000_000 + 2 * 3600 + 14 * 60)
    #expect(limit.resetText(now: now) == "resets in 2h 14m")
    #expect(Limit(provider: "a", label: "A", window: "w", used: 50, resetsAt: 999_000).resetText(now: now) == nil)
    #expect(Limit(provider: "a", label: "A", window: "w", used: 50, resetsAt: nil).resetText(now: now) == nil)
}

@Test(arguments: [(0, "0s"), (45, "45s"), (60, "1m"), (720, "12m"), (3600, "1h"), (8040, "2h 14m"), (86_400, "1d"), (273_600, "3d 4h"), (-5, "0s")])
func durations(seconds: Int, text: String) {
    #expect(Duration.short(seconds) == text)
}

@Test func headlineLabels() {
    #expect(Headline(kind: "needs_you", title: "", at: 0).label == "Needs you")
    #expect(Headline(kind: "needs_you", title: "", at: 0).needsAction)
    #expect(!Headline(kind: "finished", title: "", at: 0).needsAction)
    #expect(Headline(kind: "something_new", title: "", at: 0).label == "Bridge")
}
