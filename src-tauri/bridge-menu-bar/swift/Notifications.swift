import Foundation
import UserNotifications

typealias NotificationClickHandler = @convention(c) (UnsafePointer<CChar>) -> Void
typealias NotificationStatusHandler = @convention(c) (UnsafePointer<CChar>) -> Void

enum BridgeNotification {
    static let approvalCategory = "bridge.approval"
    static let chatCategory = "bridge.chat"
    static let allowOnce = "allow-once"
    static let decline = "decline"
    static let open = "open"
    static let sessionKey = "sessionId"
    static let approvalKey = "approvalEventId"
}

struct NotificationPayload: Decodable {
    var title: String
    var body: String
    var sessionId: String?
    var approvalEventId: Int64?
}

func notificationCategories() -> Set<UNNotificationCategory> {
    let allow = UNNotificationAction(identifier: BridgeNotification.allowOnce, title: "Allow once", options: [.authenticationRequired])
    let decline = UNNotificationAction(identifier: BridgeNotification.decline, title: "Decline", options: [.destructive])
    let open = UNNotificationAction(identifier: BridgeNotification.open, title: "Open", options: [.foreground])
    return [
        UNNotificationCategory(identifier: BridgeNotification.approvalCategory, actions: [allow, decline, open], intentIdentifiers: [], options: []),
        UNNotificationCategory(identifier: BridgeNotification.chatCategory, actions: [open], intentIdentifiers: [], options: []),
    ]
}

func notificationRequest(_ data: Data) -> UNNotificationRequest? {
    guard let payload = try? JSONDecoder().decode(NotificationPayload.self, from: data),
          !payload.title.isEmpty else { return nil }
    let content = UNMutableNotificationContent()
    content.title = payload.title
    content.body = payload.body
    var info: [String: Any] = [:]
    if let session = payload.sessionId, !session.isEmpty {
        info[BridgeNotification.sessionKey] = session
        if let approval = payload.approvalEventId {
            info[BridgeNotification.approvalKey] = NSNumber(value: approval)
            content.categoryIdentifier = BridgeNotification.approvalCategory
        } else {
            content.categoryIdentifier = BridgeNotification.chatCategory
        }
    }
    content.userInfo = info
    let identifier = (info[BridgeNotification.sessionKey] as? String).map { "bridge.chat.\($0)" } ?? UUID().uuidString
    return UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
}

func notificationClickJSON(_ actionIdentifier: String, _ userInfo: [AnyHashable: Any]) -> String? {
    let action: String
    switch actionIdentifier {
    case UNNotificationDismissActionIdentifier:
        return nil
    case UNNotificationDefaultActionIdentifier:
        action = "default"
    default:
        action = actionIdentifier
    }
    var object: [String: Any] = ["action": action]
    if let session = userInfo[BridgeNotification.sessionKey] as? String {
        object["sessionId"] = session
    }
    if let approval = userInfo[BridgeNotification.approvalKey] as? NSNumber {
        object["approvalEventId"] = approval.int64Value
    }
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
    return String(data: data, encoding: .utf8)
}

final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    var onClick: NotificationClickHandler?

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        defer { completionHandler() }
        guard let onClick = onClick,
              let json = notificationClickJSON(response.actionIdentifier, response.notification.request.content.userInfo) else { return }
        json.withCString { onClick($0) }
    }
}

private let notificationDelegate = NotificationDelegate()
private var notificationsInstalled = false

func notificationsAvailable() -> Bool {
    Bundle.main.bundleIdentifier != nil && Bundle.main.bundleURL.pathExtension == "app"
}

@_cdecl("bridge_notifications_install")
public func installNotifications(_ handler: @escaping @convention(c) (UnsafePointer<CChar>) -> Void) -> Bool {
    guard notificationsAvailable() else { return false }
    notificationDelegate.onClick = handler
    let center = UNUserNotificationCenter.current()
    center.delegate = notificationDelegate
    center.setNotificationCategories(notificationCategories())
    notificationsInstalled = true
    return true
}

func notificationStatusName(_ authorization: UNAuthorizationStatus, _ alertStyle: UNAlertStyle) -> String {
    switch authorization {
    case .notDetermined:
        return "notAsked"
    case .denied:
        return "off"
    default:
        return alertStyle == .none ? "off" : "allowed"
    }
}

@_cdecl("bridge_notifications_status")
public func notificationStatus(_ ask: Bool, _ handler: @escaping @convention(c) (UnsafePointer<CChar>) -> Void) -> Bool {
    guard notificationsInstalled else { return false }
    let center = UNUserNotificationCenter.current()
    let report: (UNNotificationSettings) -> Void = { settings in
        notificationStatusName(settings.authorizationStatus, settings.alertStyle).withCString { handler($0) }
    }
    center.getNotificationSettings { settings in
        guard ask, settings.authorizationStatus == .notDetermined else { return report(settings) }
        center.requestAuthorization(options: [.alert]) { _, _ in center.getNotificationSettings(completionHandler: report) }
    }
    return true
}

@_cdecl("bridge_notifications_post")
public func postNotification(_ bytes: UnsafePointer<UInt8>, _ count: Int) -> Bool {
    guard notificationsInstalled, count > 0, count <= 65_536,
          let request = notificationRequest(Data(bytes: bytes, count: count)) else { return false }
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
        switch settings.authorizationStatus {
        case .authorized, .provisional:
            center.add(request)
        case .notDetermined:
            center.requestAuthorization(options: [.alert]) { granted, _ in
                if granted { center.add(request) }
            }
        default:
            break
        }
    }
    return true
}
