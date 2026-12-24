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
}

enum Appshot {
    static let textLimit = 20_000
    static let textNodes = 4000
    static let textSeconds: TimeInterval = 1.5
    /// Accessibility and the window server can round a frame differently.
    static let frameTolerance: CGFloat = 2

    /// The window server's number for the app's focused window: the one at the
    /// same frame, else its frontmost ordinary window, else any of its windows.
    static func pick(_ windows: [AppshotWindowInfo], pid: pid_t, frame: CGRect?) -> UInt32? {
        let own = windows.filter { $0.pid == pid && $0.bounds.width > 0 && $0.bounds.height > 0 }
        if let frame, let match = own.first(where: { close($0.bounds, frame) }) { return match.number }
        return (own.first { $0.layer == 0 } ?? own.first)?.number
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
            return AppshotWindowInfo(number: number, pid: pid, layer: layer, bounds: rect)
        }
    }

    /// Reads the app's focused window. Slow apps take up to `textSeconds`: call off the main thread.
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
        if let refusal = config.appshotRefusal(bundleId: bundleId, windowTitle: params.windowTitle) {
            params.refused = refusal
            return params
        }
        params.windowId = pick(onScreenWindows(), pid: pid, frame: frame)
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
