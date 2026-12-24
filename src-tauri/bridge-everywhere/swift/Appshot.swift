import AppKit

/// What both Option keys send the host: the front app's window, named, with
/// the window number the host captures and the text Accessibility can read.
/// `refused` says why nothing was captured.
struct AppshotParams: Codable, Equatable {
    var bundleId: String
    var appName: String
    var windowTitle: String
    var windowId: UInt32?
    var text: String?
    var refused: String?
}

/// One on-screen window as the window server lists it, front to back.
struct AppshotWindowInfo: Equatable {
    var number: UInt32
    var pid: pid_t
    var layer: Int
    var bounds: CGRect
    /// The window server's name for it. macOS gives it only with Screen Recording.
    var title = ""
}

enum Appshot {
    static let textLimit = 20_000
    static let textNodes = 4000
    static let textSeconds: TimeInterval = 1.5
    /// Accessibility and the window server can round a frame differently.
    static let frameTolerance: CGFloat = 2

    /// The window server's entry for the app's focused window: the one at the
    /// same frame, else its frontmost ordinary window, else any of its windows.
    static func pick(_ windows: [AppshotWindowInfo], pid: pid_t, frame: CGRect?) -> AppshotWindowInfo? {
        let own = windows.filter { $0.pid == pid && $0.bounds.width > 0 && $0.bounds.height > 0 }
        if let frame, let match = own.first(where: { close($0.bounds, frame) }) { return match }
        return own.first { $0.layer == 0 } ?? own.first
    }

    private static func close(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.minX - b.minX) <= frameTolerance && abs(a.minY - b.minY) <= frameTolerance
            && abs(a.width - b.width) <= frameTolerance && abs(a.height - b.height) <= frameTolerance
    }

    static func onScreenWindows() -> [AppshotWindowInfo] {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
        return list.compactMap { entry in
            guard let number = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            return AppshotWindowInfo(number: number, pid: pid, layer: layer, bounds: rect, title: entry[kCGWindowName as String] as? String ?? "")
        }
    }

    /// Names the picked window, or refuses it. Accessibility and the window
    /// server can disagree on the title, and either one alone can mark a
    /// private window, so both are checked before anything is read.
    static func settle(_ params: inout AppshotParams, picked: AppshotWindowInfo?, config: EverywhereConfig) {
        let bundleId = params.bundleId
        let titles = [params.windowTitle, picked?.title ?? ""]
        params.windowTitle = titles.first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""
        params.refused = titles.lazy.compactMap { config.appshotRefusal(bundleId: bundleId, windowTitle: $0) }.first
        params.windowId = params.refused == nil ? picked?.number : nil
    }

    /// Bridge's own window, on the main thread: AppKit names it. Accessibility
    /// answers a request to its own process on the calling thread, so the
    /// background read other apps get is not safe here; the picture stands alone.
    static func readOwn(_ window: NSWindow?, config: EverywhereConfig) -> AppshotParams {
        var params = AppshotParams(bundleId: EverywhereConfig.bridgeBundle, appName: "Bridge", windowTitle: window?.title ?? "", windowId: nil, text: nil, refused: nil)
        guard let window, window.isVisible, window.windowNumber > 0 else {
            params.refused = "Bridge has no window on screen."
            return params
        }
        settle(&params, picked: AppshotWindowInfo(number: UInt32(window.windowNumber), pid: getpid(), layer: 0, bounds: window.frame), config: config)
        return params
    }

    /// Reads another app's focused window. Slow apps take up to `textSeconds`: call off the main thread.
    static func read(pid: pid_t, bundleId: String, appName: String, config: EverywhereConfig, trusted: Bool) -> AppshotParams {
        var params = AppshotParams(bundleId: bundleId, appName: appName, windowTitle: "", windowId: nil, text: nil, refused: nil)
        var frame: CGRect?
        var window: AXUIElement?
        if trusted {
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, AXField.messagingTimeout)
            window = AX.element(app, kAXFocusedWindowAttribute) ?? AX.element(app, kAXMainWindowAttribute)
            if let window {
                params.windowTitle = AX.string(window, kAXTitleAttribute) ?? ""
                if let origin = AX.point(window, kAXPositionAttribute), let size = AX.size(window, kAXSizeAttribute) {
                    frame = CGRect(origin: origin, size: size)
                }
            }
        }
        settle(&params, picked: pick(onScreenWindows(), pid: pid, frame: frame), config: config)
        if params.refused != nil { return params }
        if let window {
            let text = AX.visibleText(in: window, skipping: AXUIElementCreateSystemWide(), limit: textLimit, nodes: textNodes, seconds: textSeconds)
            params.text = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text
        }
        if params.windowId == nil, params.text == nil {
            params.refused = "Bridge could not find a window of \(appName) on screen."
        }
        return params
    }
}
