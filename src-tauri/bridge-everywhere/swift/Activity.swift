import AppKit

/// Which app and window the person works in, for work sessions. Reported
/// when the app or the window title changes, deduplicated and batched. Text
/// rides along only when the capture level keeps text from that app.
final class ActivityTracker {
    static let pollSeconds: TimeInterval = 3
    static let flushSeconds: TimeInterval = 30
    static let batch = 20
    static let maxQueued = 200
    static let textLimit = 2000

    private let config: () -> EverywhereConfig?
    private let send: ([ActivityEvent]) -> Void
    private(set) var queue: [ActivityEvent] = []
    private var last: (String, String)?
    private var timers: [Timer] = []
    private var observer: NSObjectProtocol?

    init(config: @escaping () -> EverywhereConfig?, send: @escaping ([ActivityEvent]) -> Void) {
        self.config = config
        self.send = send
    }

    var running: Bool { !timers.isEmpty }

    func start() {
        guard timers.isEmpty else { return }
        observer = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
            self?.sample()
        }
        timers = [
            Timer.scheduledTimer(withTimeInterval: Self.pollSeconds, repeats: true) { [weak self] _ in self?.sample() },
            Timer.scheduledTimer(withTimeInterval: Self.flushSeconds, repeats: true) { [weak self] _ in self?.flush() },
        ]
        sample()
    }

    func stop() {
        if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        observer = nil
        timers.forEach { $0.invalidate() }
        timers = []
        flush()
        last = nil
    }

    func sample() {
        guard let config = config(), config.active(Date()),
              let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != getpid(),
              let bundle = app.bundleIdentifier else { return }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, AXField.messagingTimeout)
        let window = AX.element(element, kAXFocusedWindowAttribute)
        let title = window.flatMap { AX.string($0, kAXTitleAttribute) } ?? ""
        note(bundle: bundle, appName: app.localizedName ?? bundle, title: title, config: config) {
            guard let window else { return nil }
            return AX.visibleText(in: window, skipping: AXUIElementCreateSystemWide(), limit: Self.textLimit)
        }
    }

    /// One observation. `text` is read only when it may be kept.
    func note(bundle: String, appName: String, title: String, config: EverywhereConfig, at date: Date = Date(), text: () -> String?) {
        let access = config.access(bundleId: bundle, windowTitle: title, role: "", subrole: nil)
        if let last, last == (bundle, title) { return }
        last = (bundle, title)
        // Off, skipped and private: not even the title is noted.
        guard access.readable else { return }
        let kept = config.remembersText(access) ? text().flatMap { $0.isEmpty ? nil : EverywhereText.head($0, Self.textLimit) } : nil
        queue.append(ActivityEvent(observedAt: EverywhereMain.timestamp(date), bundleId: bundle, appName: appName, windowTitle: title, text: kept))
        if queue.count > Self.maxQueued { queue.removeFirst(queue.count - Self.maxQueued) }
        if queue.count >= Self.batch { flush() }
    }

    func flush() {
        guard !queue.isEmpty else { return }
        let events = queue
        queue = []
        send(events)
    }
}
