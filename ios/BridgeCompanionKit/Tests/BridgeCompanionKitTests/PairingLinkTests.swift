import Foundation
import Testing
@testable import BridgeCompanionKit

let hub = String(repeating: "ab", count: 32)
let code = "abcdefghijklmnopqrstuvwxy_-"
let secret = String(repeating: "S", count: 42) + "_"
let companionId = "cmp_" + String(repeating: "0f", count: 16)

func link(_ query: String) -> URL {
    URL(string: "bridge-companion://pair?\(query)")!
}

@Test func readsTheLinkTheMacShows() throws {
    // As `bridge-core/src/companion/cloud.rs` builds it.
    let url = link("v=1&cloud=https%3A%2F%2Fbridge-cloud.agentclash.dev&hub=\(hub)&code=\(code)")
    let pairing = try #require(PairingLink(url: url))
    #expect(pairing.cloud.absoluteString == "https://bridge-cloud.agentclash.dev")
    #expect(pairing.hub == hub)
    #expect(pairing.code == code)
}

@Test(arguments: [
    "v=2&cloud=https://c.example&hub=\(hub)&code=\(code)",
    "cloud=https://c.example&hub=\(hub)&code=\(code)",
    "v=1&cloud=http://c.example&hub=\(hub)&code=\(code)",
    "v=1&cloud=https://c.example/path&hub=\(hub)&code=\(code)",
    "v=1&cloud=https://user@c.example&hub=\(hub)&code=\(code)",
    "v=1&cloud=https://c.example&hub=\(hub.uppercased())&code=\(code)",
    "v=1&cloud=https://c.example&hub=\(hub.dropLast())&code=\(code)",
    "v=1&cloud=https://c.example&hub=\(hub)&code=\(code.dropLast())",
    "v=1&cloud=https://c.example&hub=\(hub)&code=\(code.dropLast())%2B",
    "v=1&cloud=https://c.example&hub=\(hub)&code=\(code)&code=\(code)",
    "v=1&cloud=http://127.0.0.1:8787&hub=\(hub)&code=\(code)",
])
func refusesAnythingElse(query: String) {
    #expect(PairingLink(url: link(query)) == nil)
}

@Test func refusesOtherSchemesAndHosts() {
    let query = "v=1&cloud=https://c.example&hub=\(hub)&code=\(code)"
    #expect(PairingLink(url: URL(string: "https://pair?\(query)")!) == nil)
    #expect(PairingLink(url: URL(string: "bridge-companion://open?\(query)")!) == nil)
}

@Test func loopbackOnlyWhenAllowed() throws {
    let url = link("v=1&cloud=http://127.0.0.1:8787&hub=\(hub)&code=\(code)")
    let pairing = try #require(PairingLink(url: url, allowLoopback: true))
    #expect(pairing.cloud.absoluteString == "http://127.0.0.1:8787")
    #expect(PairingLink(url: link("v=1&cloud=http://localhost:8787&hub=\(hub)&code=\(code)"), allowLoopback: true) == nil)
}

@Test func credentials() throws {
    let cloud = URL(string: "https://c.example")!
    let value = "bcp1.\(hub).\(companionId).\(secret)"
    let credential = try #require(CompanionCredential(cloud: cloud, value: value))
    #expect(credential.companionId == companionId)
    #expect(CompanionCredential(cloud: cloud, value: "bcp2.\(hub).\(companionId).\(secret)") == nil)
    #expect(CompanionCredential(cloud: cloud, value: "bcp1.\(hub).\(companionId).\(secret.dropLast())") == nil)
    #expect(CompanionCredential(cloud: cloud, value: "bcp1.\(hub).dev_\(companionId.dropFirst(4)).\(secret)") == nil)
    #expect(CompanionCredential(cloud: cloud, value: "bcp1.\(hub).\(companionId).\(secret).x") == nil)
    let stored = try JSONEncoder().encode(credential)
    #expect(try JSONDecoder().decode(CompanionCredential.self, from: stored) == credential)
}

@Test func aTamperedStoredCredentialDoesNotLoad() throws {
    let json = #"{"cloud":"https://c.example","value":"bcp1.nothex.cmp_x.short"}"#
    #expect(throws: DecodingError.self) { try JSONDecoder().decode(CompanionCredential.self, from: Data(json.utf8)) }
}
