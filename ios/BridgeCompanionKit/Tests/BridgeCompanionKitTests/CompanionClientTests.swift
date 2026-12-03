import Foundation
import Testing
@testable import BridgeCompanionKit

/// Answers a session's requests from a closure, and remembers them.
final class StubProtocol: URLProtocol, @unchecked Sendable {
    struct Seen: @unchecked Sendable {
        let method: String
        let path: String
        let authorization: String?
        let body: [String: Any]?
    }

    typealias Answer = @Sendable (Seen) -> (Int, String)?

    private static let lock = NSLock()
    nonisolated(unsafe) private static var answers: [String: Answer] = [:]
    nonisolated(unsafe) private static var seen: [String: [Seen]] = [:]

    /// A session whose requests go to `answer`. `nil` means the network is down.
    static func session(_ answer: @escaping Answer) -> (URLSession, () -> [Seen]) {
        let id = UUID().uuidString
        lock.withLock { answers[id] = answer }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        configuration.httpAdditionalHeaders = ["x-stub": id]
        return (URLSession(configuration: configuration), { lock.withLock { seen[id] ?? [] } })
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let id = request.value(forHTTPHeaderField: "x-stub") ?? ""
        var data = request.httpBody
        if data == nil, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 65_536)
            let count = stream.read(&buffer, maxLength: buffer.count)
            stream.close()
            data = count > 0 ? Data(buffer.prefix(count)) : nil
        }
        let body = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let request = Seen(method: request.httpMethod ?? "", path: request.url?.path ?? "",
                           authorization: request.value(forHTTPHeaderField: "authorization"), body: body)
        let answer = Self.lock.withLock {
            Self.seen[id, default: []].append(request)
            return Self.answers[id]
        }
        guard let (status, text) = answer?(request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let response = HTTPURLResponse(url: self.request.url!, statusCode: status, httpVersion: nil, headerFields: ["content-type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(text.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

let pairing = PairingLink(url: URL(string: "bridge-companion://pair?v=1&cloud=https://c.example&hub=\(hub)&code=\(code)")!)!
let credentialValue = "bcp1.\(hub).\(companionId).\(secret)"
let companionJSON = #"{"id":"\#(companionId)","name":"Ada's iPhone","platform":"ios","notifications":true,"live_activity":false,"paired_at":"2026-12-03T10:00:00.000Z"}"#
let device = CompanionClient.Device(name: "Ada's iPhone", model: "iPhone17,1", appVersion: "1.0")

@Test func pairsWithTheCodeAndGetsACredential() async throws {
    let (session, seen) = StubProtocol.session { _ in (201, #"{"companion":\#(companionJSON),"credential":"\#(credentialValue)"}"#) }
    let (credential, companion) = try await CompanionClient(session: session)
        .pair(pairing, device: device, apnsToken: "a1b2", environment: .development)
    #expect(credential.value == credentialValue)
    #expect(credential.cloud.absoluteString == "https://c.example")
    #expect(companion.name == "Ada's iPhone")
    #expect(!companion.liveActivity)

    let sent = try #require(seen().first)
    #expect(sent.method == "POST")
    #expect(sent.path == "/v1/companion/pair")
    #expect(sent.authorization == nil)
    #expect(sent.body?["hub"] as? String == hub)
    #expect(sent.body?["code"] as? String == code)
    #expect(sent.body?["platform"] as? String == "ios")
    #expect(sent.body?["apns_environment"] as? String == "development")
    #expect(sent.body?["apns_token"] as? String == "a1b2")
    #expect(sent.body?["model"] as? String == "iPhone17,1")
}

@Test(arguments: [(404, CompanionClient.Failure.codeNotValid), (409, .tooMany), (500, .server(500))])
func pairingRefusals(status: Int, failure: CompanionClient.Failure) async {
    let (session, _) = StubProtocol.session { _ in (status, #"{"error":"x"}"#) }
    await #expect(throws: failure) {
        try await CompanionClient(session: session).pair(pairing, device: device, apnsToken: nil, environment: .production)
    }
}

@Test func aCredentialThatIsNotOneIsMalformed() async {
    let (session, _) = StubProtocol.session { _ in (201, #"{"companion":\#(companionJSON),"credential":"nope"}"#) }
    await #expect(throws: CompanionClient.Failure.malformed) {
        try await CompanionClient(session: session).pair(pairing, device: device, apnsToken: nil, environment: .production)
    }
}

@Test func offline() async {
    let (session, _) = StubProtocol.session { _ in nil }
    await #expect(throws: CompanionClient.Failure.offline) {
        try await CompanionClient(session: session).pair(pairing, device: device, apnsToken: nil, environment: .production)
    }
}

@Test func readsStatusWithTheCredential() async throws {
    let (session, seen) = StubProtocol.session { _ in (200, #"{"companion":\#(companionJSON),"status":\#(cloudStatus)}"#) }
    let credential = try #require(CompanionCredential(cloud: URL(string: "https://c.example")!, value: credentialValue))
    let (companion, status) = try await CompanionClient(session: session).status(credential)
    #expect(companion.id == companionId)
    #expect(status?.waiting == 1)
    #expect(seen().first?.authorization == "Bearer \(credentialValue)")
    #expect(seen().first?.method == "GET")
}

@Test func statusBeforeTheMacSaidAnything() async throws {
    let (session, _) = StubProtocol.session { _ in (200, #"{"companion":\#(companionJSON),"status":null}"#) }
    let credential = try #require(CompanionCredential(cloud: URL(string: "https://c.example")!, value: credentialValue))
    let (_, status) = try await CompanionClient(session: session).status(credential)
    #expect(status == nil)
}

@Test func aRemovedPhoneIsUnpaired() async throws {
    let (session, _) = StubProtocol.session { _ in (401, #"{"error":"unauthorized"}"#) }
    let credential = try #require(CompanionCredential(cloud: URL(string: "https://c.example")!, value: credentialValue))
    await #expect(throws: CompanionClient.Failure.unpaired) { try await CompanionClient(session: session).status(credential) }
    // Unpairing a phone that is already gone is done.
    try await CompanionClient(session: session).unpair(credential)
}

@Test func tokenUpdatesSendSetsAndExplicitNulls() async throws {
    let (session, seen) = StubProtocol.session { _ in (200, #"{"companion":\#(companionJSON)}"#) }
    let credential = try #require(CompanionCredential(cloud: URL(string: "https://c.example")!, value: credentialValue))
    let client = CompanionClient(session: session)
    try await client.update(.init(activityStart: .set("ff00"), activity: .clear), credential)
    try await client.update(.init(), credential)

    let sent = seen()
    #expect(sent.count == 1, "an empty update sends nothing")
    let body = try #require(sent.first?.body)
    #expect(sent.first?.method == "PUT")
    #expect(sent.first?.path == "/v1/companion/tokens")
    #expect(body["activity_start_token"] as? String == "ff00")
    #expect(body["activity_token"] is NSNull)
    #expect(body["apns_token"] == nil)
}

@Test func pushUnavailableIsNamed() {
    #expect(CompanionClient.failure(503, Data(#"{"error":"push_unavailable"}"#.utf8)) == .pushUnavailable)
    #expect(CompanionClient.failure(503, Data("{}".utf8)) == .server(503))
}

@Test func hexTokens() {
    #expect(CompanionClient.hex(Data([0x00, 0xab, 0x0f])) == "00ab0f")
}
