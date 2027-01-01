import AppKit
import Carbon

/// Bridge Everywhere on the Mac: watches typing in other apps (or the
/// practice field), asks the host for a suggestion when the person pauses,
/// shows it at the caret, and puts it in the field a phrase or word at a time.
/// Main thread only.
final class EverywhereController {
    /// Tab twice expands a field only up to this size: replacing a whole long
    /// document is never what rough notes need.
    static let expandLimit = 2000

    struct Suggestion {
        let assistId: String
        let field: EverywhereField
        var remaining: String
        var accepted: String
        let sources: [EverywhereSource]
    }

    struct Pending {
        let serial: Int
        let field: EverywhereField
        let signature: String
        let mode: EverywhereMode
        let fullText: String?
    }

    struct UndoRecord {
        let field: EverywhereField
        let range: NSRange
        let inserted: String
        let original: String
        let selection: NSRange
        let assistId: String
    }

    enum KeySource {
        case tap
        case local(NSWindow)
    }

    let host: HostLink
    private(set) var config: EverywhereConfig?
    private(set) var router = KeyRouter()
    let overlay = Overlay()
    let ask = AskPanel()
    let edge = EdgeHandle()
    private(set) var practice: PracticeWindow?
    private let tap = KeyTap()
    private lazy var activity = ActivityTracker(config: { [weak self] in self?.config }) { [weak self] events in
        self?.host.post("everywhere/record_everywhere_activity", ActivityParams(events: events))
    }
    private var localMonitor: Any?
    private var trustTimer: Timer?
    private var pauseTimer: Timer?
    private var routerTimer: Timer?
    private var resumeTimer: Timer?
    private var activationObserver: NSObjectProtocol?
    private var terminationObserver: NSObjectProtocol?
    private var electron = ElectronAccess()
    private var appshotKeys = AppshotKeys()
    private var composition = Composition()
    private var inputSourceObserver: NSObjectProtocol?
    /// An appshot is being read, captured or handed to a chat: another press waits for it.
    private var appshotBusy = false

    private(set) var current: Suggestion?
    private(set) var pending: Pending?
    private(set) var undo: UndoRecord?
    private var quietSignature: String?
    private var serial = 0
    private var lastSource: KeySource = .tap
    private var askFront: FieldSnapshot?
    private(set) var lastError: String?
    /// What was asked of the host, in order: for the E2E and diagnostics. Never text.
    private(set) var log: [String] = []
    /// The E2E drives the practice field without making Bridge the active app.
    var practiceFocusOverride = false

    init(host: HostLink) {
        self.host = host
        tap.onKey = { [weak self] stroke, event in self?.tapKey(stroke, event) ?? false }
        tap.onClick = { [weak self] in
            self?.appshotKeys.click()
            self?.clicked()
        }
        edge.onToggle = { [weak self] in self?.togglePause() }
        ask.onAsk = { [weak self] question, include in self?.asked(question, include: include) }
        let workspace = NSWorkspace.shared.notificationCenter
        activationObserver = workspace.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            self?.clicked()
            self?.prepare(app)
        }
        terminationObserver = workspace.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.electron.forget(app.processIdentifier)
        }
        composition.use(.current())
        let sourceChanged = Notification.Name(kTISNotifySelectedKeyboardInputSourceChanged as String)
        inputSourceObserver = DistributedNotificationCenter.default().addObserver(forName: sourceChanged, object: nil, queue: .main) { [weak self] _ in
            self?.composition.use(.current())
        }
    }

    /// An app in front that hides its text until asked (Electron) is asked,
    /// once, when Everywhere or Appshots may read it.
    private func prepare(_ app: NSRunningApplication?) {
        guard let app, watching, let config, let bundle = app.bundleIdentifier else { return }
        let readable = config.mayAskForText(bundleId: bundle, everywhereActive: active)
        _ = electron.ask(pid: app.processIdentifier, readable: readable, electron: ElectronAccess.isElectron(bundleURL: app.bundleURL))
    }

    var watching: Bool { tap.running }
    var active: Bool { config?.active(Date()) == true }
    var appshotsOn: Bool { config?.appshotsOn == true }

    // MARK: Settings

    func configure(_ next: EverywhereConfig) {
        config = next
        router.tabTwiceEnabled = next.settings.tabTwice
        router.askEnabled = next.settings.askEnabled
        for panel in [overlay.panel, ask.panel, edge.panel] { panel.hideFromShares(next.settings.hideFromScreenShare) }
        if !active { clearAll() }
        refreshWatching()
        refreshEdge()
        practice?.setStatus(practiceStatus())
        scheduleResume()
    }

    /// Watch other apps only while on, not paused, and allowed by Accessibility.
    /// Appshots alone needs the key tap and nothing else. Until Accessibility
    /// is granted, check again every two seconds.
    func refreshWatching() {
        let trusted = AXIsProcessTrusted()
        let wanted = active || appshotsOn
        if wanted && trusted {
            if !tap.running { _ = tap.start() }
            trustTimer?.invalidate()
            trustTimer = nil
        } else {
            tap.stop()
            appshotKeys.reset()
            if wanted, trustTimer == nil {
                trustTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
                    if AXIsProcessTrusted() { self?.refreshWatching() }
                }
            } else if !wanted {
                trustTimer?.invalidate()
                trustTimer = nil
            }
        }
        if active && trusted {
            activity.start()
        } else {
            activity.stop()
        }
        if wanted && trusted { prepare(NSWorkspace.shared.frontmostApplication) }
        if !appshotsOn { appshotKeys.reset() }
        setLocalMonitor(active)
        EverywhereStatus.running = tap.running && active
    }

    private func refreshEdge() {
        guard let config, config.settings.enabled, config.settings.showEdgeHandle else {
            edge.hide()
            return
        }
        edge.show(paused: config.pausedNow(Date()))
    }

    /// A pause with an end resumes by itself.
    private func scheduleResume() {
        resumeTimer?.invalidate()
        resumeTimer = nil
        guard let config, config.settings.paused, let until = config.settings.pausedUntil.flatMap(EverywhereConfig.parseDate), until > Date() else { return }
        let timer = Timer(fire: until.addingTimeInterval(0.5), interval: 0, repeats: false) { [weak self] _ in
            guard let self, let config = self.config else { return }
            self.configure(config)
        }
        RunLoop.main.add(timer, forMode: .common)
        resumeTimer = timer
    }

    func practiceStatus() -> String {
        guard let config, config.settings.enabled else {
            return "Bridge Everywhere is off. Turn it on in Settings → Everywhere to practice here."
        }
        if config.pausedNow(Date()) { return "Everywhere is paused. Resume it from the edge handle or from Settings." }
        return "Type, then pause: a suggestion appears. Tab keeps the next phrase, Shift+Tab one word, Esc says not now. In an empty box, press Tab twice to write the reply. Hold ⌥⌘ to ask."
    }

    func stop() {
        clearAll()
        tap.stop()
        appshotKeys.reset()
        activity.stop()
        setLocalMonitor(false)
        trustTimer?.invalidate()
        trustTimer = nil
        resumeTimer?.invalidate()
        edge.hide()
        ask.close()
        host.failAll("Everywhere stopped.")
        EverywhereStatus.running = false
    }

    private func clearAll() {
        abandon()
        pending = nil
        overlay.hide()
        router.reset()
        pauseTimer?.invalidate()
        routerTimer?.invalidate()
        if let config, !config.settings.enabled { ask.close() }
    }

    // MARK: Practice

    func openPractice(activate: Bool = true) {
        if practice == nil {
            let window = PracticeWindow()
            window.onClose = { [weak self] in
                self?.abandon()
                self?.practice = nil
            }
            practice = window
        }
        practice?.setStatus(practiceStatus())
        practice?.show(activate: activate)
    }

    private var practiceFocused: Bool {
        guard let practice, practice.window.isVisible else { return false }
        return practice.window.isKeyWindow || practiceFocusOverride
    }

    private func setLocalMonitor(_ on: Bool) {
        if on, localMonitor == nil {
            localMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .flagsChanged, .leftMouseDown]) { [weak self] event in
                guard let self else { return event }
                return self.localEvent(event) ? nil : event
            }
        } else if !on, let monitor = localMonitor {
            NSEvent.removeMonitor(monitor)
            localMonitor = nil
        }
    }

    /// The practice field's events; Bridge's other windows are left alone.
    /// Returns true to swallow the event.
    func localEvent(_ event: NSEvent) -> Bool {
        guard active, let practice, event.window === practice.window else { return false }
        if event.type == .leftMouseDown {
            clicked()
            return false
        }
        return route(KeyTap.stroke(event), source: .local(practice.window)) { [weak practice] in
            practice?.window.sendEvent(event)
        }
    }

    // MARK: Keys

    private func tapKey(_ stroke: KeyStroke, _ event: CGEvent) -> Bool {
        // Before every other check: an appshot is taken from Bridge's own window too. Never swallowed.
        if appshotsOn, appshotKeys.key(stroke) {
            DispatchQueue.main.async { [weak self] in self?.takeAppshot() }
        }
        // Bridge's own windows: the practice field has its own monitor.
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid() || ask.panel.isKeyWindow { return false }
        guard active else { return false }
        // A Tab is held only in a field Everywhere may read: elsewhere it is the app's at once.
        if current == nil, stroke.kind == .tab, !stroke.modified, !stroke.shift, !focusedFieldReadable() { return false }
        let copy = event.copy()
        return route(stroke, source: .tap) {
            if let copy { Typist.post(copy, pid: nil) }
        }
    }

    /// Routes one key; returns true to swallow it. The work runs right after,
    /// so an event tap never waits on another app.
    @discardableResult
    func route(_ stroke: KeyStroke, source: KeySource, replay: @escaping () -> Void) -> Bool {
        let stroke = composition.key(stroke) ? stroke.asTyping : stroke
        let result = router.key(stroke, suggestionShowing: current != nil, now: EverywhereMain.clock)
        if result.effects.contains(.holdTab) { lastSource = source }
        let typed = !result.consume && stroke.kind != .modifiers
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.perform(result.effects, replay: replay)
            if typed { self.typed() }
        }
        return result.consume
    }

    func perform(_ effects: [RouterEffect], replay: () -> Void) {
        for effect in effects {
            switch effect {
            case .acceptPhrase: accept(EverywhereText.nextPhrase)
            case .acceptWord: accept(EverywhereText.nextWord)
            case .dismiss: dismiss()
            case .hide: abandon()
            case .holdTab, .armAsk: armRouterTimer()
            case .resendTab: resendTab()
            case .replay:
                replay()
                typed()
            case .tabTwice: tabTwice()
            case .undo: undoTabTwice()
            case .cancelAsk: break
            case .openAsk: openAsk()
            }
        }
    }

    private func armRouterTimer() {
        routerTimer?.invalidate()
        let timer = Timer(timeInterval: KeyRouter.doubleTabWindow + 0.01, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.perform(self.router.tick(now: EverywhereMain.clock), replay: {})
        }
        RunLoop.main.add(timer, forMode: .common)
        routerTimer = timer
    }

    private func resendTab() {
        switch lastSource {
        case .tap:
            Typist.key(48, pid: nil)
        case .local(let window):
            if let tab = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: EverywhereMain.clock, windowNumber: window.windowNumber, context: nil, characters: "\t", charactersIgnoringModifiers: "\t", isARepeat: false, keyCode: 48) {
                window.sendEvent(tab)
            }
        }
        typed()
    }

    /// The person typed: drop what is showing or on its way, and wait for the next pause.
    func typed() {
        if let pending, pending.mode != .continue { overlay.hide() }
        pending = nil
        abandon()
        restartPauseTimer()
    }

    private func clicked() {
        router.movedOn()
        composition.confirmed()
        if let pending, pending.mode != .continue { overlay.hide() }
        pending = nil
        abandon()
        pauseTimer?.invalidate()
    }

    private func restartPauseTimer() {
        pauseTimer?.invalidate()
        guard let config, active else { return }
        let timer = Timer(timeInterval: Double(max(config.settings.pauseMs, 150)) / 1000, repeats: false) { [weak self] _ in
            self?.considerSuggesting()
        }
        RunLoop.main.add(timer, forMode: .common)
        pauseTimer = timer
    }

    // MARK: Suggestions

    func focusedField() -> EverywhereField? {
        if practiceFocused { return practice?.field }
        guard AXIsProcessTrusted() else { return nil }
        return AXField.focused()
    }

    private func readable(_ field: EverywhereField) -> Bool {
        config?.access(bundleId: field.bundleId, windowTitle: field.windowTitle, role: field.role, subrole: field.subrole).readable == true
    }

    private func focusedFieldReadable() -> Bool {
        guard let field = focusedField() else { return false }
        return readable(field)
    }

    /// The person paused. Ask for a suggestion if the caret ends a word in a field Everywhere may read.
    func considerSuggesting() {
        // Not over text Tab twice just wrote: Esc there takes the text back.
        guard current == nil, pending == nil, !router.undoOpen, active else { return }
        guard let field = focusedField() else {
            noteMissingField()
            return
        }
        guard readable(field) else {
            noteTry(field.appName, .notRead)
            return
        }
        guard let text = field.read() else {
            noteTry(field.appName, .noField)
            return
        }
        guard !composing(in: field) else {
            noteTry(field.appName, .composing)
            return
        }
        guard text.selection.length == 0, EverywhereText.caretAtWordEnd(before: text.before, after: text.after) else { return }
        guard field.caretRect() != nil else {
            noteTry(field.appName, .noCaret)
            return
        }
        if quietSignature == text.signature { return }
        quietSignature = nil
        request(.continue, field: field, text: text, fullText: nil)
    }

    /// An input method's text is still unconfirmed. The field is believed when
    /// it says; otherwise the keys typed so far decide.
    private func composing(in field: EverywhereField) -> Bool {
        guard composition.method.composes else { return false }
        guard let unconfirmed = field.unconfirmed() else { return composition.open }
        if !unconfirmed { composition.confirmed() }
        return unconfirmed
    }

    private func noteMissingField() {
        guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != getpid() else { return }
        let name = front.localizedName ?? ""
        guard let config, let bundle = front.bundleIdentifier else {
            noteTry(name, .noField)
            return
        }
        let outcome = EverywhereLastTry.missingFieldOutcome(
            appReadable: config.access(bundleId: bundle, windowTitle: "", role: "", subrole: nil).readable,
            windowReadable: {
                guard let title = AX.focusedWindowTitle(pid: front.processIdentifier) else { return true }
                return config.access(bundleId: bundle, windowTitle: title, role: "", subrole: nil).readable
            })
        noteTry(name, outcome)
    }

    /// What Settings shows under the status line: the app and what happened, never text.
    private func noteTry(_ app: String, _ outcome: EverywhereLastTry.Outcome, detail: String? = nil) {
        EverywhereStatus.lastTry = EverywhereLastTry(app: app, outcome: outcome, detail: detail, at: Date())
    }

    private func request(_ mode: EverywhereMode, field: EverywhereField, text: FieldText, fullText: String?) {
        pauseTimer?.invalidate()
        serial += 1
        let id = serial
        pending = Pending(serial: id, field: field, signature: text.signature, mode: mode, fullText: fullText)
        if mode != .continue, let caret = field.caretRect() {
            overlay.showBusy(Self.busyLabel(mode), caret: caret)
        }
        log.append("complete \(mode.rawValue)")
        host.call("everywhere/everywhere_complete", CompleteParams(mode: mode, field: field.snapshot(text))) { [weak self] (result: Result<CompleteResult, HostError>) in
            self?.completed(result, serial: id)
        }
    }

    static func busyLabel(_ mode: EverywhereMode) -> String {
        switch mode {
        case .write: return "Writing a reply…"
        case .expand: return "Expanding your notes…"
        case .rewrite: return "Rewriting…"
        case .continue: return ""
        }
    }

    private func completed(_ result: Result<CompleteResult, HostError>, serial id: Int) {
        guard let pending, pending.serial == id else { return }
        self.pending = nil
        if pending.mode != .continue { overlay.hide() }
        let reply: CompleteResult
        switch result {
        case .success(let value):
            reply = value
        case .failure(let error):
            lastError = error.message
            log.append("error")
            // A newer request overtook this one: nothing went wrong.
            if error.message != Self.superseded { noteTry(pending.field.appName, .error, detail: error.message) }
            return
        }
        // A reply for text that is no longer there is dropped.
        guard active, let now = pending.field.read(), now.signature == pending.signature else {
            log.append("stale")
            return
        }
        guard !reply.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            log.append("empty")
            noteTry(pending.field.appName, .nothingToSuggest)
            return
        }
        if pending.mode == .continue {
            noteTry(pending.field.appName, .suggested)
            current = Suggestion(assistId: reply.assistId, field: pending.field, remaining: reply.text, accepted: "", sources: reply.sources)
            showCurrent()
        } else if applyTabTwice(reply, pending: pending, text: now) {
            noteTry(pending.field.appName, .suggested)
        }
    }

    /// The host's refusal for a suggestion a newer one overtook (`bridge_everywhere::SUPERSEDED`).
    static let superseded = "A newer suggestion was asked for."

    private func showCurrent() {
        guard let current, let caret = current.field.caretRect() else {
            overlay.hide()
            // Never drawn: Tab must not insert it, and it is not one the person ignored.
            if let unseen = self.current, unseen.accepted.isEmpty {
                noteTry(unseen.field.appName, .noCaret)
                self.current = nil
            }
            return
        }
        let label = EverywhereText.sourceLabel(current.sources.map(\.app))
        overlay.show(
            text: current.remaining, chip: label.isEmpty ? "Tab to accept" : "\(label) · Tab",
            caret: caret, textLeft: current.field.textLeft(), fieldRight: current.field.fieldRight())
    }

    private func accept(_ take: (String) -> String) {
        guard var suggestion = current else { return }
        let piece = take(suggestion.remaining)
        guard !piece.isEmpty, suggestion.field.insert(piece) else {
            abandon()
            return
        }
        suggestion.accepted += piece
        suggestion.remaining = String(suggestion.remaining.dropFirst(piece.count))
        current = suggestion
        if suggestion.remaining.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            router.suggestionTaken(now: EverywhereMain.clock)
            finish("accepted")
        } else {
            showCurrent()
            // Another app may report the moved caret a moment later.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                if self?.current != nil { self?.showCurrent() }
            }
        }
    }

    private func dismiss() {
        guard let suggestion = current else { return }
        quietSignature = suggestion.field.read()?.signature
        finish(suggestion.accepted.isEmpty ? "dismissed" : "partial")
    }

    /// Typing over it, a click, or another app in front.
    func abandon() {
        guard let suggestion = current else { return }
        finish(suggestion.accepted.isEmpty ? "ignored" : "partial")
    }

    private func finish(_ outcome: String) {
        guard let suggestion = current else { return }
        current = nil
        overlay.hide()
        record(suggestion.assistId, outcome: outcome, accepted: suggestion.accepted, final: finalText(suggestion.field))
    }

    /// The field's text after the person moved on, only where text may be kept.
    private func finalText(_ field: EverywhereField) -> String? {
        guard let config else { return nil }
        let access = config.access(bundleId: field.bundleId, windowTitle: field.windowTitle, role: field.role, subrole: field.subrole)
        guard config.remembersText(access), field.bundleId != EverywhereConfig.practiceBundle, let text = field.read() else { return nil }
        return EverywhereText.tail(text.whole, 2000)
    }

    private func record(_ assistId: String, outcome: String, accepted: String, final: String?) {
        log.append("assist \(outcome)")
        host.post("everywhere/record_everywhere_assist", AssistParams(assistId: assistId, outcome: outcome, acceptedText: accepted, finalText: final))
    }

    // MARK: Tab twice

    private func tabTwice() {
        if let pending {
            // Already writing: these Tabs add nothing.
            guard pending.mode == .continue else { return }
            self.pending = nil
        }
        abandon()
        guard active, let field = focusedField(), readable(field), let text = field.read() else {
            giveBackTabs()
            return
        }
        let mode = EverywhereMode.tabTwice(text: text.whole, selected: text.selected)
        var full: String?
        switch mode {
        case .expand:
            guard let whole = field.fullText(limit: Self.expandLimit) else {
                giveBackTabs()
                return
            }
            full = whole
        case .rewrite where text.selection.length > FieldText.selectedLimit:
            giveBackTabs()
            return
        default:
            break
        }
        request(mode, field: field, text: text, fullText: full)
    }

    private func giveBackTabs() {
        resendTab()
        resendTab()
    }

    private func applyTabTwice(_ reply: CompleteResult, pending: Pending, text: FieldText) -> Bool {
        let output = reply.text
        let field = pending.field
        let range: NSRange
        let original: String
        if pending.mode == .expand {
            guard let whole = pending.fullText,
                  field.replace(NSRange(location: 0, length: (whole as NSString).length), expected: whole, with: output) else { return false }
            original = whole
            range = NSRange(location: 0, length: (output as NSString).length)
        } else {
            guard field.insert(output) else { return false }
            original = text.selected
            range = NSRange(location: text.selection.location, length: (output as NSString).length)
        }
        undo = UndoRecord(field: field, range: range, inserted: output, original: original, selection: text.selection, assistId: reply.assistId)
        router.tabTwiceInserted(now: EverywhereMain.clock)
        log.append("inserted \(pending.mode.rawValue)")
        let assist = reply.assistId
        DispatchQueue.main.asyncAfter(deadline: .now() + KeyRouter.undoWindow + 0.1) { [weak self] in
            guard let self, let undo = self.undo, undo.assistId == assist else { return }
            self.undo = nil
            self.record(assist, outcome: "accepted", accepted: output, final: self.finalText(field))
        }
        return true
    }

    private func undoTabTwice() {
        guard let saved = undo else { return }
        undo = nil
        guard saved.field.replace(saved.range, expected: saved.inserted, with: saved.original) else {
            log.append("undo refused")
            return
        }
        saved.field.select(saved.selection)
        record(saved.assistId, outcome: "undone", accepted: "", final: nil)
    }

    // MARK: Ask

    func openAsk() {
        guard let config, active, config.settings.askEnabled else { return }
        abandon()
        var front: FieldSnapshot?
        if let field = focusedField(), readable(field), let text = field.read() {
            front = field.snapshot(text)
        } else if AXIsProcessTrusted(), let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != getpid(), let bundle = app.bundleIdentifier {
            let element = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(element, AXField.messagingTimeout)
            let window = AX.element(element, kAXFocusedWindowAttribute)
            let title = window.flatMap { AX.string($0, kAXTitleAttribute) } ?? ""
            if config.access(bundleId: bundle, windowTitle: title, role: "", subrole: nil).readable {
                let visible = window.map { AX.visibleText(in: $0, skipping: AXUIElementCreateSystemWide(), limit: 3000) } ?? ""
                front = FieldSnapshot(bundleId: bundle, appName: app.localizedName ?? bundle, windowTitle: title, role: "", subrole: nil, textBefore: "", textAfter: "", selectedText: "", visibleText: visible, url: nil)
            }
        }
        askFront = front
        let label = front.map { $0.windowTitle.isEmpty ? $0.appName : "\($0.appName) · \($0.windowTitle)" }
        ask.open(front: label, include: config.settings.askIncludeFrontApp)
        log.append("ask opened")
    }

    private func asked(_ question: String, include: Bool) {
        let front = include ? askFront : nil
        ask.showThinking()
        log.append("ask")
        host.call("everywhere/everywhere_ask", AskParams(question: question, includeFrontApp: front != nil, frontApp: front)) { [weak self] (result: Result<AskResult, HostError>) in
            switch result {
            case .success(let reply): self?.ask.show(answer: reply.answer, sources: reply.sources, calls: reply.unrestrictedCalls ?? [])
            case .failure(let error): self?.ask.show(error: error.message)
            }
        }
    }

    // MARK: Appshots

    /// Both Option keys: the front app's window, Bridge's own included, goes to
    /// the host, which captures it and hands it to a chat. Another app is read
    /// off the main thread so a slow one never holds the key tap.
    func takeAppshot() {
        guard let config, config.appshotsOn, !appshotBusy else { return }
        appshotBusy = true
        guard let app = NSWorkspace.shared.frontmostApplication, !app.isTerminated else {
            sendAppshot(AppshotParams(bundleId: "", appName: "", windowTitle: "", windowId: nil, text: nil, refused: "There is no app in front to capture."))
            return
        }
        if app.processIdentifier == getpid() {
            sendAppshot(Appshot.readOwn(NSApp.mainWindow ?? NSApp.keyWindow, config: config))
            return
        }
        let pid = app.processIdentifier
        let bundle = app.bundleIdentifier ?? ""
        let name = app.localizedName ?? bundle
        let trusted = AXIsProcessTrusted()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let params = Appshot.read(pid: pid, bundleId: bundle, appName: name, config: config, trusted: trusted)
            EverywhereMain.schedule { self?.sendAppshot(params) }
        }
    }

    /// The next appshot waits until the host has captured this one and handed it over.
    private func sendAppshot(_ params: AppshotParams) {
        log.append(params.refused == nil ? "appshot" : "appshot refused")
        host.call("everywhere/appshot", params) { [weak self] (_: Result<Nothing, HostError>) in
            self?.appshotBusy = false
        }
    }

    // MARK: Pause

    func togglePause() {
        guard let config else { return }
        let pause = !config.pausedNow(Date())
        log.append(pause ? "pause" : "resume")
        host.call("everywhere/pause", PauseParams(paused: pause)) { [weak self] (result: Result<EverywhereConfig, HostError>) in
            switch result {
            case .success(let next): self?.configure(next)
            case .failure(let error):
                self?.lastError = error.message
                self?.log.append("pause failed")
            }
        }
    }
}

/// Read from any thread by the host's status call.
enum EverywhereStatus {
    private static let lock = NSLock()
    private static var _running = false
    private static var _lastTry: EverywhereLastTry?

    static var running: Bool {
        get { lock.lock(); defer { lock.unlock() }; return _running }
        set { lock.lock(); _running = newValue; lock.unlock() }
    }

    static var lastTry: EverywhereLastTry? {
        get { lock.lock(); defer { lock.unlock() }; return _lastTry }
        set { lock.lock(); _lastTry = newValue; lock.unlock() }
    }
}
