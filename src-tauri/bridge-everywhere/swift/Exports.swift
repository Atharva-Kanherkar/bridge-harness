import AppKit

private var controller: EverywhereController?

@_cdecl("bridge_everywhere_start")
public func bridgeEverywhereStart(_ handler: @escaping @convention(c) (UnsafePointer<CChar>) -> Void) -> Bool {
    guard Thread.isMainThread else { return false }
    if controller != nil { return true }
    _ = NSApplication.shared
    controller = EverywhereController(host: HostLink { data in
        String(decoding: data, as: UTF8.self).withCString { handler($0) }
    })
    return true
}

@_cdecl("bridge_everywhere_configure")
public func bridgeEverywhereConfigure(_ bytes: UnsafePointer<UInt8>, _ count: Int) -> Bool {
    guard Thread.isMainThread, let controller, let config = EverywhereConfig.decode(Data(bytes: bytes, count: count)) else { return false }
    controller.configure(config)
    return true
}

@_cdecl("bridge_everywhere_deliver")
public func bridgeEverywhereDeliver(_ bytes: UnsafePointer<UInt8>, _ count: Int) {
    let data = Data(bytes: bytes, count: count)
    EverywhereMain.schedule { controller?.host.deliver(data) }
}

@_cdecl("bridge_everywhere_accessibility")
public func bridgeEverywhereAccessibility() -> Bool {
    AXIsProcessTrusted()
}

@_cdecl("bridge_everywhere_request_access")
public func bridgeEverywhereRequestAccess() -> Bool {
    AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
}

@_cdecl("bridge_everywhere_running")
public func bridgeEverywhereRunning() -> Bool {
    EverywhereStatus.running
}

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

var everywhereController: EverywhereController? { controller }
