import Foundation

/// The phone's side of Bridge Cloud (`cloud/src/companion.ts`): pair with a
/// code once, then manage its own push tokens with its credential. It never
/// holds a WorkOS token and cannot reach anything else.
public struct CompanionClient: Sendable {
    public let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public enum Failure: Error, Equatable, Sendable {
        /// The code is unknown, used or expired: ask the Mac for a new one.
        case codeNotValid
        /// The person has the most phones Bridge pairs.
        case tooMany
        /// The credential was refused: the phone was removed. Forget it.
        case unpaired
        /// Bridge Cloud cannot reach Apple yet.
        case pushUnavailable
        case server(Int)
        case offline
        case malformed
    }

    public enum APNsEnvironment: String, Codable, Sendable {
        case production, development
    }

    public struct Device: Sendable {
        public var name: String
        /// `iPhone17,1`.
        public var model: String?
        public var appVersion: String?

        public init(name: String, model: String?, appVersion: String?) {
            self.name = name
            self.model = model
            self.appVersion = appVersion
        }
    }

    public struct Companion: Codable, Equatable, Sendable {
        public var id: String
        public var name: String
        public var notifications: Bool
        public var liveActivity: Bool

        enum CodingKeys: String, CodingKey {
            case id, name, notifications
            case liveActivity = "live_activity"
        }
    }

    /// A token to set, or to clear (`null` on the wire). Absent tokens are left alone.
    public enum TokenChange: Equatable, Sendable {
        case set(String)
        case clear
    }

    public struct Tokens: Equatable, Sendable {
        public var apns: TokenChange?
        public var activityStart: TokenChange?
        public var activity: TokenChange?

        public init(apns: TokenChange? = nil, activityStart: TokenChange? = nil, activity: TokenChange? = nil) {
            self.apns = apns
            self.activityStart = activityStart
            self.activity = activity
        }

        var json: [String: Any] {
            var out: [String: Any] = [:]
            for (key, change) in [("apns_token", apns), ("activity_start_token", activityStart), ("activity_token", activity)] {
                switch change {
                case .set(let token): out[key] = token
                case .clear: out[key] = NSNull()
                case nil: break
                }
            }
            return out
        }
    }

    /// Hex, as APNs wants it in a path.
    public static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }

    // MARK: calls

    public func pair(_ link: PairingLink, device: Device, apnsToken: String?, environment: APNsEnvironment) async throws -> (CompanionCredential, Companion) {
        var body: [String: Any] = [
            "hub": link.hub,
            "code": link.code,
            "name": String(device.name.prefix(100)),
            "platform": "ios",
            "apns_environment": environment.rawValue,
        ]
        if let model = device.model { body["model"] = String(model.prefix(64)) }
        if let version = device.appVersion { body["app_version"] = String(version.prefix(32)) }
        if let apnsToken { body["apns_token"] = apnsToken }
        let (status, data) = try await send("POST", link.cloud, "/v1/companion/pair", body: body, credential: nil)
        switch status {
        case 201: break
        case 404: throw Failure.codeNotValid
        case 409: throw Failure.tooMany
        default: throw Self.failure(status, data)
        }
        struct Answer: Decodable { let companion: Companion; let credential: String }
        guard let answer = try? JSONDecoder().decode(Answer.self, from: data),
              let credential = CompanionCredential(cloud: link.cloud, value: answer.credential) else { throw Failure.malformed }
        return (credential, answer.companion)
    }

    /// Still paired, and the status the Mac last sent (nil before the first).
    public func status(_ credential: CompanionCredential) async throws -> (Companion, BridgeActivityAttributes.ContentState?) {
        let (status, data) = try await send("GET", credential.cloud, "/v1/companion", body: nil, credential: credential)
        guard status == 200 else { throw Self.failure(status, data) }
        struct Answer: Decodable { let companion: Companion; let status: BridgeActivityAttributes.ContentState? }
        guard let answer = try? JSONDecoder().decode(Answer.self, from: data) else { throw Failure.malformed }
        return (answer.companion, answer.status)
    }

    public func update(_ tokens: Tokens, _ credential: CompanionCredential) async throws {
        guard !tokens.json.isEmpty else { return }
        let (status, data) = try await send("PUT", credential.cloud, "/v1/companion/tokens", body: tokens.json, credential: credential)
        guard status == 200 else { throw Self.failure(status, data) }
    }

    public func unpair(_ credential: CompanionCredential) async throws {
        let (status, data) = try await send("DELETE", credential.cloud, "/v1/companion", body: nil, credential: credential)
        // Already gone is what was asked for.
        guard status == 200 || status == 401 else { throw Self.failure(status, data) }
    }

    // MARK: plumbing

    static func failure(_ status: Int, _ data: Data) -> Failure {
        if status == 401 { return .unpaired }
        let code = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
        if status == 503, code == "push_unavailable" { return .pushUnavailable }
        return .server(status)
    }

    private func send(_ method: String, _ cloud: URL, _ path: String, body: [String: Any]?, credential: CompanionCredential?) async throws -> (Int, Data) {
        guard let url = URL(string: path, relativeTo: cloud)?.absoluteURL else { throw Failure.malformed }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "accept")
        if let credential {
            request.setValue("Bearer \(credential.value)", forHTTPHeaderField: "authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw Failure.malformed }
            return (http.statusCode, data)
        } catch let failure as Failure {
            throw failure
        } catch {
            throw Failure.offline
        }
    }
}
