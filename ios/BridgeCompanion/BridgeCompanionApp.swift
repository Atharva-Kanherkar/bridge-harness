import BridgeCompanionKit
import SwiftUI
import UIKit
import UserNotifications

@main
struct BridgeCompanionApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var scenePhase
    private let store = CompanionStore.shared

    var body: some Scene {
        WindowGroup {
            ContentView(store: store)
                .onOpenURL { store.open($0) }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active { Task { await store.refresh() } }
                }
        }
    }
}

/// Push registration, and the activity watchers. These start at launch, not
/// with a window: a push-to-start wakes the app in the background to hand
/// it the new activity's token, and no view exists then.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        CompanionStore.shared.start()
        application.registerForRemoteNotifications()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        CompanionStore.shared.received(apnsToken: CompanionClient.hex(deviceToken))
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // No token, no notifications: the Live Activity still works by its own tokens.
    }

    /// Show Bridge's notifications while the app is open too.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }
}
