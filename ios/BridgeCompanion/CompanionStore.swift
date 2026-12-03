import ActivityKit
import BridgeCompanionKit
import Foundation
import Observation
import UIKit
import UserNotifications

/// The app's one piece of state: whether this phone is paired, what the Mac
/// last said, and the three push tokens Bridge Cloud needs to reach it.
///
/// Tokens are not stored: iOS hands each one again on every launch, so they
/// are uploaded as they arrive and again whenever the app opens.
@MainActor @Observable
final class CompanionStore {
    static let shared = CompanionStore()

    enum Phase: Equatable { case unpaired, pairing, paired }

    private(set) var phase: Phase = .unpaired
    private(set) var companion: CompanionClient.Companion?
    private(set) var status: BridgeActivityAttributes.ContentState?
    var message: String?

    private let client = CompanionClient()
    private var credential: CompanionCredential?
    private var started = false
    private var watched: Set<String> = []

    /// Plain notifications.
    private var apnsToken: String?
    /// Lets Bridge Cloud start the Live Activity when the app is not running.
    private var startToken: String?
    /// Updates the running Live Activity.
    private var activityToken: String?

    /// How long the island trusts a status before it dims it. Matches the cloud.
    static let staleAfter: TimeInterval = 20 * 60

    static var environment: CompanionClient.APNsEnvironment {
        #if DEBUG
        return .development
        #else
        return .production
        #endif
    }

    static var allowLoopback: Bool {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }

    var liveActivitiesEnabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }
    var activityRunning: Bool { !Activity<BridgeActivityAttributes>.activities.isEmpty }

    // MARK: lifecycle

    func start() {
        guard !started else { return }
        started = true
        credential = Keychain.load()
        phase = credential == nil ? .unpaired : .paired
        Task { await watchStartTokens() }
        Task { await watchNewActivities() }
        for activity in Activity<BridgeActivityAttributes>.activities { watch(activity) }
        if credential != nil { Task { await askForNotifications() } }
    }

    func received(apnsToken token: String) {
        guard token != apnsToken else { return }
        apnsToken = token
        Task { await send(.init(apns: .set(token))) }
    }

    /// Asks Bridge Cloud whether this phone is still paired and what the Mac
    /// last said, puts that on a running activity, and uploads the tokens again.
    func refresh() async {
        guard let credential else { return }
        do {
            let (companion, status) = try await client.status(credential)
            self.companion = companion
            self.status = status
            message = nil
            if let status { await show(status) }
            await send(allTokens)
        } catch CompanionClient.Failure.unpaired {
            forget()
            message = "This iPhone was disconnected from Bridge. Connect it again from your Mac."
        } catch {
            message = Self.describe(error)
        }
    }

    // MARK: pairing

    func open(_ url: URL) {
        // The island's own link just opens the app.
        if url.scheme == PairingLink.scheme, url.host == "open" { return }
        guard let link = PairingLink(url: url, allowLoopback: Self.allowLoopback) else {
            message = "That is not a Bridge pairing code. Make a new one on your Mac."
            return
        }
        Task { await pair(link) }
    }

    func pair(_ link: PairingLink) async {
        let previous = credential
        phase = .pairing
        message = nil
        do {
            let (credential, companion) = try await client.pair(link, device: Self.device, apnsToken: apnsToken, environment: Self.environment)
            try Keychain.save(credential)
            self.credential = credential
            self.companion = companion
            phase = .paired
            // Scanning a new code moves this phone to the new pairing.
            if let previous, previous != credential { try? await client.unpair(previous) }
            await askForNotifications()
            await send(allTokens)
            await refresh()
        } catch {
            phase = credential == nil ? .unpaired : .paired
            message = Self.describe(error)
        }
    }

    func disconnect() async {
        guard let credential else { return }
        do {
            try await client.unpair(credential)
        } catch {
            message = Self.describe(error)
            return
        }
        forget()
        for activity in Activity<BridgeActivityAttributes>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    private func forget() {
        Keychain.delete()
        credential = nil
        companion = nil
        status = nil
        phase = .unpaired
    }

    // MARK: the Live Activity

    /// Starts the activity from the app. Bridge Cloud starts it on its own by
    /// push once it has the start token; this is for right now.
    func showOnIsland() {
        guard liveActivitiesEnabled else {
            message = "Live Activities are off for Bridge. Turn them on in Settings > Bridge."
            return
        }
        guard !activityRunning else { return }
        let content = ActivityContent(state: status ?? .empty, staleDate: Date().addingTimeInterval(Self.staleAfter))
        do {
            let activity = try Activity.request(attributes: BridgeActivityAttributes(), content: content, pushType: .token)
            watch(activity)
        } catch {
            message = "The Dynamic Island could not start: \(error.localizedDescription)"
        }
    }

    private func show(_ status: BridgeActivityAttributes.ContentState) async {
        let content = ActivityContent(state: status, staleDate: Date().addingTimeInterval(Self.staleAfter))
        for activity in Activity<BridgeActivityAttributes>.activities {
            await activity.update(content)
        }
    }

    private func watchStartTokens() async {
        for await token in Activity<BridgeActivityAttributes>.pushToStartTokenUpdates {
            let hex = CompanionClient.hex(token)
            startToken = hex
            await send(.init(activityStart: .set(hex)))
        }
    }

    private func watchNewActivities() async {
        for await activity in Activity<BridgeActivityAttributes>.activityUpdates {
            watch(activity)
        }
    }

    private func watch(_ activity: Activity<BridgeActivityAttributes>) {
        guard watched.insert(activity.id).inserted else { return }
        Task {
            for await token in activity.pushTokenUpdates {
                let hex = CompanionClient.hex(token)
                activityToken = hex
                await send(.init(activity: .set(hex)))
            }
        }
        Task {
            for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                watched.remove(activity.id)
                // With no activity token, Bridge Cloud starts a new one by push.
                let others = Activity<BridgeActivityAttributes>.activities.contains { $0.id != activity.id && $0.activityState == .active }
                if !others {
                    activityToken = nil
                    await send(.init(activity: .clear))
                }
                return
            }
        }
    }

    // MARK: plumbing

    private var allTokens: CompanionClient.Tokens {
        .init(apns: apnsToken.map { .set($0) },
              activityStart: startToken.map { .set($0) },
              activity: activityToken.map { .set($0) })
    }

    /// Best effort: a token that fails to upload goes again on the next refresh.
    private func send(_ tokens: CompanionClient.Tokens) async {
        guard let credential else { return }
        do {
            try await client.update(tokens, credential)
        } catch CompanionClient.Failure.unpaired {
            forget()
        } catch {}
    }

    private func askForNotifications() async {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
    }

    private static var device: CompanionClient.Device {
        var info = utsname()
        uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { raw in
            String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
        }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        return .init(name: UIDevice.current.name, model: model.isEmpty ? nil : model, appVersion: version)
    }

    static func describe(_ error: Error) -> String {
        switch error as? CompanionClient.Failure {
        case .codeNotValid: "That code expired or was already used. Make a new one on your Mac."
        case .tooMany: "Bridge already has 10 iPhones connected. Remove one on your Mac first."
        case .pushUnavailable: "Bridge Cloud is not set up to reach iPhones yet."
        case .offline: "Bridge could not reach Bridge Cloud. Check your connection."
        case .unpaired: "This iPhone was disconnected from Bridge."
        case .server(let status): "Bridge Cloud had a problem (error \(status)). Try again."
        case .malformed, nil: "Something went wrong. Try again."
        }
    }
}
