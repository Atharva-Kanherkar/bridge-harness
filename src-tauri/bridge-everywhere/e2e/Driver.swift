import AppKit
import ScreenCaptureKit

// The practice-field E2E (examples/everywhere_e2e.rs). It drives the real
// controller, key router, overlay, Ask panel and edge handle through the
// practice window, with events delivered the way the local monitor delivers
// them, against a host that the example backs with an embedded Bridge core.
// Compiled only with the `e2e` feature.

private struct Step: Encodable {
    var name: String
    var ok: Bool
    var detail: String
    var ms: Int
    var shot: String?
}

private final class Driver {
    let out: URL
    let live: Bool
    let controller: EverywhereController
    let practice: PracticeWindow
    var steps: [Step] = []
    var typingFallbacks = 0
    var captureError: String?

    init(out: URL, live: Bool, controller: EverywhereController) {
        self.out = out
        self.live = live
        self.controller = controller
        controller.openPractice(activate: false)
        controller.practiceFocusOverride = true
        practice = controller.practice!
    }

    var text: String { practice.textView.string }
    var replyWait: TimeInterval { live ? 30 : 4 }

    // MARK: Running the app while waiting

    func pump(_ seconds: TimeInterval) {
        let end = Date().addingTimeInterval(seconds)
        repeat {
            if let event = NSApp.nextEvent(matching: .any, until: Date().addingTimeInterval(0.01), inMode: .default, dequeue: true) {
                NSApp.sendEvent(event)
            }
        } while Date() < end
    }

    @discardableResult
    func wait(_ timeout: TimeInterval, until condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if condition() { return true }
            pump(0.02)
        }
        return condition()
    }

    // MARK: Keys, as the local monitor sees them

    func event(_ type: NSEvent.EventType, _ characters: String, code: UInt16, flags: NSEvent.ModifierFlags = []) -> NSEvent {
        NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags, timestamp: EverywhereMain.clock,
                         windowNumber: practice.window.windowNumber, context: nil, characters: characters,
                         charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!
    }

    /// What the monitor does: the controller first, then the window if the key was not swallowed.
    func deliver(_ event: NSEvent) {
        if !controller.localEvent(event) { practice.window.sendEvent(event) }
        pump(0.03)
    }

    func tab(shift: Bool = false) { deliver(event(.keyDown, shift ? "\u{19}" : "\t", code: 48, flags: shift ? [.shift] : [])) }
    func escape() { deliver(event(.keyDown, "\u{1b}", code: 53)) }

    func type(_ string: String) {
        for char in string {
            let before = text
            deliver(event(.keyDown, String(char), code: 0))
            if text == before {
                // The text view would not take a key event in a window that is not key; insert it as it would.
                practice.textView.insertText(String(char), replacementRange: practice.textView.selectedRange())
                typingFallbacks += 1
            }
        }
    }

    func setText(_ value: String, select range: NSRange? = nil) {
        practice.textView.string = value
        practice.textView.setSelectedRange(range ?? NSRange(location: (value as NSString).length, length: 0))
        controller.typed()
        pump(0.05)
    }

    // MARK: Pictures

    /// The windows as they draw themselves, composed at their screen
    /// positions on a plain backdrop. Needs no capture permission: a window
    /// capture returns nothing to a process without Screen Recording.
    func render(_ windows: [NSWindow]) -> NSBitmapImageRep? {
        let visible = windows.filter(\.isVisible)
        guard let first = visible.first else { return nil }
        let frame = visible.dropFirst().reduce(first.frame) { $0.union($1.frame) }.insetBy(dx: -16, dy: -16)
        let scale = first.backingScaleFactor
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(frame.width * scale), pixelsHigh: Int(frame.height * scale),
                                         bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                         bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        rep.size = frame.size
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        NSApp.effectiveAppearance.performAsCurrentDrawingAppearance {
            NSColor.underPageBackgroundColor.setFill()
            NSRect(origin: .zero, size: frame.size).fill()
            for window in visible {
                guard let view = window.contentView?.superview ?? window.contentView,
                      let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { continue }
                view.cacheDisplay(in: view.bounds, to: image)
                let origin = CGPoint(x: window.frame.minX - frame.minX, y: window.frame.minY - frame.minY)
                if window is EverywherePanel, window !== controller.overlay.panel {
                    // A panel's material does not draw in a snapshot: give it its backing.
                    NSColor.windowBackgroundColor.setFill()
                    NSBezierPath(roundedRect: CGRect(origin: origin, size: window.frame.size), xRadius: 12, yRadius: 12).fill()
                }
                image.draw(in: CGRect(origin: origin, size: window.frame.size), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            }
        }
        NSGraphicsContext.restoreGraphicsState()
        return rep
    }

    func shot(_ name: String, _ windows: [NSWindow]? = nil) -> String? {
        pump(0.15)
        guard let rep = render(windows ?? [practice.window, controller.overlay.panel]),
              let png = rep.representation(using: .png, properties: [:]),
              (try? png.write(to: out.appendingPathComponent(name))) != nil else { return nil }
        return name
    }

    /// One window as a screen share sees it, through ScreenCaptureKit (what
    /// Zoom, Meet and the system recorder use). `listed` is false when the
    /// share cannot see the window at all; `image` is its captured pixels.
    /// Nil before macOS 14 or when ScreenCaptureKit refuses.
    func windowCapture(_ window: NSWindow) -> (listed: Bool, image: NSBitmapImageRep?)? {
        guard #available(macOS 14.0, *) else { return nil }
        var outcome: (Bool, CGImage?)?
        var finished = false
        let number = CGWindowID(window.windowNumber)
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
            guard let content else {
                DispatchQueue.main.async { self.captureError = error.map { "\($0)" } ?? "no content"; finished = true }
                return
            }
            guard let shared = content.windows.first(where: { $0.windowID == number }) else {
                DispatchQueue.main.async { outcome = (false, nil); finished = true }
                return
            }
            let config = SCStreamConfiguration()
            config.width = Int(shared.frame.width * 2)
            config.height = Int(shared.frame.height * 2)
            config.showsCursor = false
            config.ignoreShadowsSingleWindow = true
            SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: shared), configuration: config) { image, error in
                DispatchQueue.main.async {
                    if let error { self.captureError = "\(error)" }
                    outcome = (true, image)
                    finished = true
                }
            }
        }
        wait(10) { finished }
        guard let outcome else { return nil }
        return (outcome.0, outcome.1.map { NSBitmapImageRep(cgImage: $0) })
    }

    /// Pixels that are not fully transparent, sampled on a 2 px grid.
    static func inkedPixels(_ rep: NSBitmapImageRep) -> Int {
        var count = 0
        for y in stride(from: 0, to: rep.pixelsHigh, by: 2) {
            for x in stride(from: 0, to: rep.pixelsWide, by: 2) where (rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.05 {
                count += 1
            }
        }
        return count
    }

    // MARK: Steps

    func step(_ name: String, _ body: () -> (Bool, String, String?)) {
        let start = Date()
        let (ok, detail, shot) = body()
        steps.append(Step(name: name, ok: ok, detail: detail, ms: Int(Date().timeIntervalSince(start) * 1000), shot: shot))
        print("\(ok ? "PASS" : "FAIL")  \(name)  \(detail)")
    }

    var showing: Bool { controller.current != nil && controller.overlay.visible }

    func run() {
        practice.window.setFrameOrigin(CGPoint(x: 120, y: (NSScreen.main?.visibleFrame.maxY ?? 900) - 560))
        pump(0.3)
        let fullSuggestion = live ? "" : " $4,180.00, due December 15."

        step("type a draft and pause: ghost text with a source chip") {
            type("The October invoice total was")
            let shown = wait(replyWait) { showing }
            let chip = controller.overlay.shownChip
            // Settings → Everywhere → Last try counts the practice field too.
            let tried = EverywhereStatus.lastTry
            let noted = tried?.app == "Practice" && tried?.outcome == .suggested && tried?.detail == nil
            let ok = shown && noted && !controller.overlay.shownText.isEmpty && chip.hasPrefix("From ") && (live || controller.overlay.shownText == fullSuggestion)
            return (ok, "ghost \(String(reflecting: controller.overlay.shownText)), chip \(String(reflecting: chip)), last try \(tried.map { "\($0.app) \($0.outcome.rawValue)" } ?? "none")", shot("01-suggestion.png"))
        }

        step("Tab keeps the next phrase") {
            let before = text
            let remaining = controller.current?.remaining ?? ""
            let phrase = EverywhereText.nextPhrase(remaining)
            tab()
            let ok = wait(1) { text == before + phrase } && !phrase.isEmpty
            return (ok, "inserted \(String(reflecting: phrase)); still showing \(String(reflecting: controller.current?.remaining ?? ""))", shot("02-tab-phrase.png"))
        }

        step("Shift+Tab keeps one word") {
            let before = text
            let word = EverywhereText.nextWord(controller.current?.remaining ?? "")
            tab(shift: true)
            let ok = !word.isEmpty && wait(1) { text == before + word }
            return (ok, "inserted \(String(reflecting: word))", nil)
        }

        step("Esc hides it and Everywhere stays quiet until the text changes") {
            let asked = controller.log.filter { $0.hasPrefix("complete") }.count
            escape()
            let hidden = wait(1) { !showing }
            pump(1.2)
            let quiet = controller.log.filter { $0.hasPrefix("complete") }.count == asked && controller.current == nil
            return (hidden && quiet && controller.log.contains("assist partial"), "hidden \(hidden), no new request \(quiet), recorded partial \(controller.log.contains("assist partial"))", nil)
        }

        step("typing hides a suggestion and the key reaches the field") {
            type(" in")
            let shown = wait(replyWait) { showing }
            let before = text
            type("x")
            let hidden = wait(1) { !showing }
            let ok = shown && hidden && text == before + "x" && controller.log.contains("assist ignored")
            return (ok, "shown \(shown), hidden \(hidden), field ends \(String(reflecting: String(text.suffix(6))))", nil)
        }

        step("Tab twice in an empty field writes the whole reply") {
            setText("")
            tab()
            pump(0.1)
            tab()
            let busy = wait(0.5) { controller.overlay.shownChip.hasPrefix("Writing") }
            let busyShot = shot("03-writing.png")
            let written = wait(replyWait) { !text.isEmpty && controller.pending == nil }
            let ok = written && (live || text.hasPrefix("Hi Tom,\nThe October invoice total is $4,180.00"))
            return (ok, "busy chip \(busy), wrote \(String(reflecting: String(text.prefix(60))))", shot("04-written.png") ?? busyShot)
        }

        step("Esc within five seconds takes the reply back") {
            escape()
            let ok = wait(1) { text.isEmpty } && controller.log.contains("assist undone")
            return (ok, "field \(String(reflecting: text))", nil)
        }

        step("Tab twice on rough notes expands them") {
            setText("tom invoice 4180 due dec 15")
            tab()
            pump(0.1)
            tab()
            let ok = wait(replyWait) { text != "tom invoice 4180 due dec 15" && controller.pending == nil }
            let expected = live || text == "Hi Tom, the October invoice is $4,180.00 and is due December 15."
            return (ok && expected, "now \(String(reflecting: text))", shot("05-expanded.png"))
        }

        step("Tab twice on a selection rewrites only the selection") {
            let draft = "we cant ship friday because the build is broken"
            setText(draft, select: NSRange(location: 3, length: 16))
            tab()
            pump(0.1)
            tab()
            let ok = wait(replyWait) { text != draft && controller.pending == nil }
            let expected = live ? text.hasSuffix(" because the build is broken") : text == "we can't ship on Friday because the build is broken"
            return (ok && expected, "now \(String(reflecting: text))", nil)
        }

        step("a lone Tab still reaches the field after 350 ms") {
            setText("Name:")
            tab()
            let early = text
            let ok = wait(1) { text == "Name:\t" }
            return (ok && early == "Name:", "held then sent: \(String(reflecting: text))", nil)
        }

        step("hold ⌥⌘: Ask opens, answers with sources, Esc closes") {
            setText("")
            deliver(event(.flagsChanged, "", code: 58, flags: [.option]))
            deliver(event(.flagsChanged, "", code: 55, flags: [.option, .command]))
            let opened = wait(1) { controller.ask.open }
            deliver(event(.flagsChanged, "", code: 55, flags: []))
            controller.ask.question.stringValue = "What did I work on today?"
            controller.ask.submit()
            let answered = wait(replyWait) { !controller.ask.answer.isHidden && !controller.ask.answer.stringValue.isEmpty }
            let sources = controller.ask.shownSources.count
            let picture = shot("06-ask.png", [controller.ask.panel])
            _ = controller.ask.control(controller.ask.question, textView: NSTextView(), doCommandBy: #selector(NSResponder.cancelOperation(_:)))
            let closed = wait(1) { !controller.ask.open }
            let ok = opened && answered && closed && (live || sources == 2)
            return (ok, "opened \(opened), answer \(String(reflecting: String(controller.ask.answer.stringValue.prefix(70)))), \(sources) sources, closed \(closed)", picture)
        }

        step("Ask through Codex's connectors names every call Codex ran") {
            setText("")
            deliver(event(.flagsChanged, "", code: 58, flags: [.option]))
            deliver(event(.flagsChanged, "", code: 55, flags: [.option, .command]))
            let opened = wait(1) { controller.ask.open }
            deliver(event(.flagsChanged, "", code: 55, flags: []))
            controller.ask.question.stringValue = "When is the refund flow due?"
            controller.ask.submit()
            let answered = wait(replyWait) { !controller.ask.answer.isHidden && !controller.ask.answer.stringValue.isEmpty }
            let ran = controller.ask.shownRan
            let shown = !controller.ask.ran.isHidden
            let picture = shot("08-ask-codex.png", [controller.ask.panel])
            _ = controller.ask.control(controller.ask.question, textView: NSTextView(), doCommandBy: #selector(NSResponder.cancelOperation(_:)))
            let closed = wait(1) { !controller.ask.open }
            let ok = opened && answered && closed && (live || (ran == "Codex ran Linear search_issues" && shown))
            return (ok, "opened \(opened), ran \(String(reflecting: ran)), shown \(shown), closed \(closed)", picture)
        }

        step("Ask without Codex shows no such line") {
            deliver(event(.flagsChanged, "", code: 58, flags: [.option]))
            deliver(event(.flagsChanged, "", code: 55, flags: [.option, .command]))
            let opened = wait(1) { controller.ask.open }
            deliver(event(.flagsChanged, "", code: 55, flags: []))
            let cleared = controller.ask.ran.isHidden && controller.ask.shownRan.isEmpty
            controller.ask.question.stringValue = "What did I work on today?"
            controller.ask.submit()
            let answered = wait(replyWait) { !controller.ask.answer.isHidden && !controller.ask.answer.stringValue.isEmpty }
            let hidden = controller.ask.ran.isHidden
            _ = controller.ask.control(controller.ask.question, textView: NSTextView(), doCommandBy: #selector(NSResponder.cancelOperation(_:)))
            let closed = wait(1) { !controller.ask.open }
            return (opened && cleared && answered && hidden && closed, "opened \(opened), cleared on open \(cleared), hidden \(hidden), closed \(closed)", nil)
        }

        step("hide in screen shares: every panel follows the setting") {
            guard let original = controller.config else { return (false, "no settings", nil) }
            let panels = [controller.overlay.panel, controller.ask.panel, controller.edge.panel]
            var config = original
            config.settings.hideFromScreenShare = true
            controller.configure(config)
            let hidden = panels.allSatisfy { $0.sharingType == .none }
            config.settings.hideFromScreenShare = false
            controller.configure(config)
            let shown = panels.allSatisfy { $0.sharingType == .readOnly }
            var detail = "kept out of captures when on: \(hidden), visible to them when off: \(shown)"
            var pixels = true
            setText("The October invoice total was")
            if wait(replyWait, until: { showing }) {
                let panel = controller.overlay.panel
                panel.hideFromShares(true)
                pump(0.3)
                let whileHidden = windowCapture(panel)
                panel.hideFromShares(false)
                pump(0.3)
                let whileShown = windowCapture(panel)
                if let whileHidden, let whileShown {
                    // A share lists the windows it may show. Hidden, the
                    // suggestion must be missing from that list (or capture
                    // blank); shown, it must be listed and, when this process
                    // may record the screen, captured with ink.
                    let hiddenInk = whileHidden.image.map(Driver.inkedPixels) ?? 0
                    let shownInk = whileShown.image.map(Driver.inkedPixels)
                    if let image = whileShown.image {
                        try? image.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("share-shown.png"))
                    }
                    detail += "; ScreenCaptureKit lists the suggestion window: hidden \(whileHidden.listed), shown \(whileShown.listed)"
                    if let shownInk {
                        pixels = (!whileHidden.listed || hiddenInk == 0) && whileShown.listed && shownInk > 0
                        detail += "; captured ink: hidden \(hiddenInk) px, shown \(shownInk) px"
                    } else {
                        // Without a capture nothing is proven at the pixel
                        // level; the step stands on the property check and
                        // says so.
                        detail += "; PIXEL CHECK NOT RUN: ScreenCaptureKit refused to capture (\(captureError ?? "no image"))"
                    }
                } else {
                    pixels = false
                    detail += "; ScreenCaptureKit gave nothing (\(captureError ?? "no content"))"
                }
            } else {
                pixels = false
                detail += "; no suggestion came to capture"
            }
            escape()
            controller.configure(original)
            return (hidden && shown && pixels, detail, nil)
        }

        step("the edge handle pauses Everywhere and resumes it") {
            let visible = controller.edge.visible
            controller.edge.click()
            let paused = wait(3) { controller.config?.settings.paused == true && !controller.active }
            let pausedShot = shot("07-paused.png", [practice.window, controller.edge.panel])
            setText("")
            let asked = controller.log.filter { $0.hasPrefix("complete") }.count
            type("Following up on the invoice")
            pump(1.2)
            let silent = controller.log.filter { $0.hasPrefix("complete") }.count == asked && controller.current == nil
            controller.edge.click()
            let resumed = wait(3) { controller.config?.settings.paused == false && controller.active }
            return (visible && paused && silent && resumed, "handle shown \(visible), paused \(paused), no suggestion while paused \(silent), resumed \(resumed)", pausedShot)
        }

        step("activity is recorded for work sessions") {
            guard let config = controller.config else { return (false, "no settings", nil) }
            var done = false
            var detail = ""
            let tracker = ActivityTracker(config: { config }) { events in
                self.controller.host.call("everywhere/record_everywhere_activity", ActivityParams(events: events)) { (result: Result<RecordedActivity, HostError>) in
                    switch result {
                    case .success(let counts): detail = "recorded \(counts.recorded), skipped \(counts.skipped)"
                    case .failure(let error): detail = error.message
                    }
                    done = true
                }
            }
            let start = Date().addingTimeInterval(-600)
            tracker.note(bundle: "com.apple.mail", appName: "Mail", title: "Re: October invoice", config: config, at: start) { "Tom Becker: could you confirm the October total?" }
            tracker.note(bundle: "com.apple.iWork.Numbers", appName: "Numbers", title: "Acme invoices", config: config, at: start.addingTimeInterval(120)) { nil }
            tracker.note(bundle: "com.1password.1password", appName: "1Password", title: "Vault", config: config, at: start.addingTimeInterval(180)) { "secret" }
            tracker.note(bundle: "com.apple.mail", appName: "Mail", title: "Re: October invoice (sent)", config: config, at: start.addingTimeInterval(300)) { nil }
            tracker.flush()
            let finished = wait(5) { done }
            return (finished && detail.hasPrefix("recorded 3"), detail, nil)
        }
    }

    func report() -> Int32 {
        struct Report: Encodable {
            var mode: String
            var appearance: String
            var steps: [Step]
            var log: [String]
            var typingFallbacks: Int
            var lastError: String?
            var passed: Int
            var failed: Int
        }
        let failed = steps.filter { !$0.ok }.count
        let appearance = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? "dark" : "light"
        let body = Report(mode: live ? "live" : "fixture", appearance: appearance, steps: steps, log: controller.log, typingFallbacks: typingFallbacks, lastError: controller.lastError, passed: steps.count - failed, failed: failed)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let data = try? encoder.encode(body) { try? data.write(to: out.appendingPathComponent("native-report.json")) }
        print("\(steps.count - failed)/\(steps.count) native E2E steps passed (\(appearance), \(live ? "live" : "fixture"))")
        return failed == 0 ? 0 : 1
    }
}

private struct RecordedActivity: Decodable {
    var recorded: Int
    var skipped: Int
}

/// Runs the practice-field E2E after the host has started and configured
/// Everywhere. Returns 0 when every step passed.
@_cdecl("bridge_everywhere_e2e_run")
public func bridgeEverywhereE2ERun(_ outDir: UnsafePointer<CChar>, _ live: Bool, _ appearance: UnsafePointer<CChar>) -> Int32 {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    switch String(cString: appearance) {
    case "dark": app.appearance = NSAppearance(named: .darkAqua)
    case "light": app.appearance = NSAppearance(named: .aqua)
    default: break
    }
    app.finishLaunching()
    guard let controller = everywhereController else {
        print("FAIL  Everywhere was not started")
        return 2
    }
    let out = URL(fileURLWithPath: String(cString: outDir))
    try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
    let driver = Driver(out: out, live: live, controller: controller)
    driver.run()
    let code = driver.report()
    controller.stop()
    driver.practice.window.close()
    driver.pump(0.2)
    return code
}
