import Foundation

enum NotifierCommand: Equatable {
    case post(Data)
    case status(ask: Bool)
}

func notifierCommand(_ line: Data) -> NotifierCommand? {
    guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
          let type = object["type"] as? String else { return nil }
    switch type {
    case "post":
        guard let request = object["request"] as? [String: Any],
              let data = try? JSONSerialization.data(withJSONObject: request, options: [.sortedKeys]) else { return nil }
        return .post(data)
    case "status":
        return .status(ask: object["ask"] as? Bool ?? false)
    default:
        return nil
    }
}

func notifierLine(_ object: [String: Any]) -> String? {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
    return String(data: data, encoding: .utf8)
}

func notifierClickLine(_ clickJSON: String) -> String? {
    guard let click = try? JSONSerialization.jsonObject(with: Data(clickJSON.utf8)) as? [String: Any] else { return nil }
    return notifierLine(["type": "click", "click": click])
}
