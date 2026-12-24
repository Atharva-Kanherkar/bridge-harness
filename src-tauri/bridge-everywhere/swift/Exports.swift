import AppKit

// The C ABI the host links against (src/lib.rs). Every function except
// deliver, accessibility, request_access, the screen recording pair, running
// and last_try must be called
// on the AppKit main thread.

private var controller: EverywhereController?

/// Creates the native layer. `handler` receives each request as JSON
/// (`{"id","method","params"}`) on the main thread; the host answers through
/// `bridge_everywhere_deliver`. Nothing is watched until a configure turns it on.
@_cdecl("bridge_everywhere_start")
public func bridgeEverywhereStart(_ handler: @escaping @convention(c) (UnsafePointer<CChar>) -> Void) -> Bool {
    guard Thread.isMainThread else { return false }
    if controller != nil { return true }
    // Panels need the application object; the desktop app has it already.
    _ = NSApplication.shared
    controller = EverywhereController(host: HostLink { data in
        String(decoding: data, as: UTF8.self).withCString { handler($0) }
    })
    return true
}

/// Applies a settings snapshot (`everywhere/get_everywhere_settings`'s result).
@_cdecl("bridge_everywhere_configure")
public func bridgeEverywhereConfigure(_ bytes: UnsafePointer<UInt8>, _ count: Int) -> Bool {
    guard Thread.isMainThread, let controller, let config = EverywhereConfig.decode(Data(bytes: bytes, count: count)) else { return false }
    controller.configure(config)
    return true
}

/// A reply from the host, from any thread. The bytes are copied before returning.
@_cdecl("bridge_everywhere_deliver")
public func bridgeEverywhereDeliver(_ bytes: UnsafePointer<UInt8>, _ count: Int) {
    let data = Data(bytes: bytes, count: count)
    EverywhereMain.schedule { controller?.host.deliver(data) }
}

@_cdecl("bridge_everywhere_accessibility")
public func bridgeEverywhereAccessibility() -> Bool {
    AXIsProcessTrusted()
}

/// Asks macOS to show the Accessibility prompt; returns whether it is granted now.
@_cdecl("bridge_everywhere_request_access")
public func bridgeEverywhereRequestAccess() -> Bool {
    AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
}

/// Screen Recording, which an appshot's picture needs. Checking never prompts.
@_cdecl("bridge_everywhere_screen_recording")
public func bridgeEverywhereScreenRecording() -> Bool {
    CGPreflightScreenCaptureAccess()
}

/// Asks macOS for Screen Recording and, while it is not granted, opens its
/// page in System Settings: macOS shows its own prompt only once. Returns
/// whether it is granted now.
@_cdecl("bridge_everywhere_request_screen_recording")
public func bridgeEverywhereRequestScreenRecording() -> Bool {
    if CGRequestScreenCaptureAccess() { return true }
    if let page = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
        NSWorkspace.shared.open(page)
    }
    return false
}

@_cdecl("bridge_everywhere_running")
public func bridgeEverywhereRunning() -> Bool {
    EverywhereStatus.running
}

/// The last try in another app as JSON, written into `buffer`: its length, or
/// 0 when there is none or it does not fit. From any thread.
@_cdecl("bridge_everywhere_last_try")
public func bridgeEverywhereLastTry(_ buffer: UnsafeMutablePointer<UInt8>, _ capacity: Int) -> Int {
    guard let data = EverywhereStatus.lastTry?.json, data.count <= capacity else { return 0 }
    data.copyBytes(to: buffer, count: data.count)
    return data.count
}

@_cdecl("bridge_everywhere_open_practice")
public func bridgeEverywhereOpenPractice() -> Bool {
    guard Thread.isMainThread, let controller else { return false }
    controller.openPractice()
    return true
}

@_cdecl("bridge_everywhere_stop")
public func bridgeEverywhereStop() {
    guard Thread.isMainThread else { return }
    controller?.stop()
}

@_cdecl("bridge_everywhere_schedule")
public func bridgeEverywhereSchedule(_ callback: @escaping @convention(c) (UnsafeMutableRawPointer) -> Void, _ context: UnsafeMutableRawPointer) {
    EverywhereMain.schedule { callback(context) }
}

/// For the E2E driver in the same module.
var everywhereController: EverywhereController? { controller }
