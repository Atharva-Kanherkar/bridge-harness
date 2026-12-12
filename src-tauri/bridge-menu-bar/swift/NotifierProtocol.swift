import Foundation

// The JSON lines between the shell and `Bridge (dev).app` (notifier/main.swift),
// one object per line:
//
//   shell to helper  {"type":"post","request":{...}}      one banner, as notificationRequest reads it
//                    {"type":"status","ask":true}          report permission, asking first if never asked
//   helper to shell  {"type":"hello","token":"..."}        first line: proves it is the helper the shell started
//                    {"type":"click","click":{...}}        a clicked banner, as notificationClickJSON words it
//                    {"type":"status","status":"allowed"}  as notificationStatusName words it
//
// Kept beside Notifications.swift so the native checks cover it; the menu bar
// library never calls it.

enum NotifierCommand: Equatable {
    case post(Data)
    case status(ask: Bool)
}

/// One line from the shell, or nil for anything else.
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

/// One line to the shell, without its newline.
func notifierLine(_ object: [String: Any]) -> String? {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
    return String(data: data, encoding: .utf8)
}

/// A click as the shell reads it, from the JSON notificationClickJSON made.
func notifierClickLine(_ clickJSON: String) -> String? {
    guard let click = try? JSONSerialization.jsonObject(with: Data(clickJSON.utf8)) as? [String: Any] else { return nil }
    return notifierLine(["type": "click", "click": click])
}
