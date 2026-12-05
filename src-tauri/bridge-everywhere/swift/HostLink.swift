import Foundation

// The wire between the native layer and the host (Rust): a request is
// `{"id", "method", "params"}` with a protocol method's params, and a reply is
// `{"id", "ok", "result" | "error"}`. Shapes match bridge-protocol's
// `messages::everywhere` types, which reject unknown fields.

struct FieldSnapshot: Codable, Equatable {
    var bundleId: String
    var appName: String
    var windowTitle: String
    var role: String
    var subrole: String?
    var textBefore: String
    var textAfter: String
    var selectedText: String
    var visibleText: String
    var url: String?
}

struct CompleteParams: Encodable {
    var mode: EverywhereMode
    var field: FieldSnapshot
}

struct EverywhereSource: Decodable, Equatable {
    var id: String
    var kind: String
    var app: String
    var title: String
    var excerpt: String
    var link: String?
}

struct CompleteResult: Decodable {
    var assistId: String
    var text: String
    var sources: [EverywhereSource]
}

struct AskParams: Encodable {
    var question: String
    var includeFrontApp: Bool
    var frontApp: FieldSnapshot?
}

struct AskResult: Decodable {
    var answer: String
    var sources: [EverywhereSource]
    /// Every call a lookup without read-only limits made, which the person
    /// allowed at their own risk. A host older than protocol 1.87 omits it.
    var unrestrictedCalls: [EverywhereToolCall]?
}

struct EverywhereToolCall: Decodable, Equatable {
    var harness: String
    var app: String
    var tool: String
    var ok: Bool
}

struct ActivityEvent: Codable, Equatable {
    var observedAt: String
    var bundleId: String
    var appName: String
    var windowTitle: String
    var text: String?
}

struct ActivityParams: Encodable {
    var events: [ActivityEvent]
}

struct AssistParams: Encodable {
    var assistId: String
    var outcome: String
    var acceptedText: String
    var finalText: String?
}

struct PauseParams: Encodable {
    var paused: Bool
}

/// A reply with nothing in it (`null`).
struct Nothing: Decodable {
    init() {}
    init(from decoder: Decoder) throws {}
}

enum HostError: Error, Equatable {
    case host(String)
    case wire(String)

    var message: String {
        switch self {
        case .host(let text), .wire(let text): return text
        }
    }
}

/// Requests out, replies in. Used on the main thread only.
final class HostLink {
    private let send: (Data) -> Void
    private var nextId = 1
    private var waiting: [Int: (Result<Data, HostError>) -> Void] = [:]

    init(send: @escaping (Data) -> Void) {
        self.send = send
    }

    var inFlight: Int { waiting.count }

    func call<P: Encodable, R: Decodable>(_ method: String, _ params: P, _ done: @escaping (Result<R, HostError>) -> Void) {
        let id = nextId
        nextId += 1
        let encoder = JSONEncoder()
        guard let body = try? encoder.encode(params), let name = try? encoder.encode(method) else {
            done(.failure(.wire("The request could not be encoded.")))
            return
        }
        waiting[id] = { raw in
            switch raw {
            case .success(let data):
                do {
                    done(.success(try JSONDecoder().decode(R.self, from: data)))
                } catch {
                    done(.failure(.wire("The reply was not understood: \(error)")))
                }
            case .failure(let error):
                done(.failure(error))
            }
        }
        var envelope = Data("{\"id\":\(id),\"method\":".utf8)
        envelope.append(name)
        envelope.append(Data(",\"params\":".utf8))
        envelope.append(body)
        envelope.append(Data("}".utf8))
        send(envelope)
    }

    /// Fire and forget.
    func post<P: Encodable>(_ method: String, _ params: P) {
        call(method, params) { (_: Result<Nothing, HostError>) in }
    }

    func deliver(_ data: Data) {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let id = (object["id"] as? NSNumber)?.intValue,
              let done = waiting.removeValue(forKey: id) else { return }
        if (object["ok"] as? Bool) == true {
            let result = object["result"] ?? NSNull()
            let body = (try? JSONSerialization.data(withJSONObject: result, options: [.fragmentsAllowed])) ?? Data("null".utf8)
            done(.success(body))
        } else {
            done(.failure(.host((object["error"] as? String) ?? "The request failed.")))
        }
    }

    /// Every caller still waiting hears that the host went away.
    func failAll(_ reason: String) {
        let pending = waiting
        waiting.removeAll()
        for done in pending.values { done(.failure(.host(reason))) }
    }
}

/// Runs work on the main thread from any thread, also inside AppKit's
/// tracking loops, like the menu bar's scheduler.
enum EverywhereMain {
    static func schedule(_ operation: @escaping () -> Void) {
        if Thread.isMainThread {
            operation()
            return
        }
        let runLoop = CFRunLoopGetMain()
        CFRunLoopPerformBlock(runLoop, CFRunLoopMode.commonModes.rawValue) { operation() }
        CFRunLoopWakeUp(runLoop)
    }

    static var clock: TimeInterval { ProcessInfo.processInfo.systemUptime }

    static func timestamp(_ date: Date = Date()) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }
}
