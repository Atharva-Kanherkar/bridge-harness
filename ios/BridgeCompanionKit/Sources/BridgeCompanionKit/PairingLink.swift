import Foundation

/// The link a Mac shows as a QR code:
/// `bridge-companion://pair?v=1&cloud=<origin>&hub=<64 hex>&code=<27 base64url>`.
/// The Camera app opens Bridge with it. It is a password for ten minutes, so
/// it is used once and never stored.
public struct PairingLink: Equatable, Sendable {
    /// The Bridge Cloud origin, such as `https://bridge-cloud.agentclash.dev`.
    public let cloud: URL
    public let hub: String
    public let code: String

    public static let scheme = "bridge-companion"

    /// Nil for anything that is not exactly a version 1 pairing link to an
    /// `https` origin. `allowLoopback` also takes `http://127.0.0.1`, for a
    /// debug build against a local Cloud API.
    public init?(url: URL, allowLoopback: Bool = false) {
        guard url.scheme == Self.scheme, url.host == "pair",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems else { return nil }
        var values: [String: String] = [:]
        for item in items {
            guard let value = item.value, values[item.name] == nil else { return nil }
            values[item.name] = value
        }
        guard values["v"] == "1",
              let cloudText = values["cloud"], let cloud = Self.origin(cloudText, allowLoopback: allowLoopback),
              let hub = values["hub"], Self.isHub(hub),
              let code = values["code"], Self.isCode(code) else { return nil }
        self.cloud = cloud
        self.hub = hub
        self.code = code
    }

    /// A bare origin: no path, query, fragment or credentials.
    static func origin(_ text: String, allowLoopback: Bool) -> URL? {
        guard let components = URLComponents(string: text),
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/" else { return nil }
        switch components.scheme {
        case "https": break
        case "http" where allowLoopback && host == "127.0.0.1": break
        default: return nil
        }
        var bare = URLComponents()
        bare.scheme = components.scheme
        bare.host = host
        bare.port = components.port
        return bare.url
    }

    static func isHub(_ text: String) -> Bool {
        text.count == 64 && isHex(text)
    }

    static func isCode(_ text: String) -> Bool {
        text.count == 27 && isBase64URL(text)
    }

    /// Lowercase hex only.
    static func isHex(_ text: some StringProtocol) -> Bool {
        text.allSatisfy { $0.isASCII && $0.isHexDigit && ($0.isNumber || $0.isLowercase) }
    }

    static func isBase64URL(_ text: some StringProtocol) -> Bool {
        text.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
    }
}

/// What pairing hands the phone: `bcp1.<hub>.<companion id>.<secret>`. It
/// reaches only the phone's own routes. Kept in the Keychain.
public struct CompanionCredential: Equatable, Sendable, Codable {
    public let cloud: URL
    public let value: String

    public init?(cloud: URL, value: String) {
        let parts = value.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 4, parts[0] == "bcp1", PairingLink.isHub(parts[1]),
              parts[2].count == 36, parts[2].hasPrefix("cmp_"), PairingLink.isHex(parts[2].dropFirst(4)),
              parts[3].count == 43, PairingLink.isBase64URL(parts[3]) else { return nil }
        self.cloud = cloud
        self.value = value
    }

    enum CodingKeys: String, CodingKey { case cloud, value }

    /// A stored credential is checked like a fresh one.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let cloud = try container.decode(URL.self, forKey: .cloud)
        let value = try container.decode(String.self, forKey: .value)
        guard let credential = CompanionCredential(cloud: cloud, value: value) else {
            throw DecodingError.dataCorruptedError(forKey: .value, in: container, debugDescription: "not a Bridge companion credential")
        }
        self = credential
    }

    public var companionId: String {
        String(value.split(separator: ".")[2])
    }
}
