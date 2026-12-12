import AppKit
import Foundation
import UserNotifications

// Bridge (dev).app: Notification Center for a bare `tauri dev` binary.
//
// macOS gives UNUserNotificationCenter only to an app bundle LaunchServices
// started, and `tauri dev` runs a bare binary, so its banners went nowhere.
// bridge-menu-bar/build.rs builds this small bundle from the same
// Notifications.swift; the shell starts it with
// `open -n -g <app> --args --socket <path> --token <token>` and speaks the
// lines in NotifierProtocol.swift over that socket. The socket closing (Bridge
// quit or restarted) ends the helper. Release builds never use it: they are a
// bundle and post in process.

signal(SIGPIPE, SIG_IGN)

private let writeLock = NSLock()
private var socketDescriptor: Int32 = -1

func send(_ line: String?) {
    guard let line = line else { return }
    writeLock.lock()
    defer { writeLock.unlock() }
    guard socketDescriptor >= 0 else { return }
    let bytes = Array((line + "\n").utf8)
    var offset = 0
    while offset < bytes.count {
        let written = bytes[offset...].withUnsafeBytes { write(socketDescriptor, $0.baseAddress, $0.count) }
        if written <= 0 { return }
        offset += written
    }
}

func argument(_ flag: String) -> String? {
    let arguments = CommandLine.arguments
    guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}

func connectSocket(_ path: String) -> Int32? {
    let descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
    guard descriptor >= 0 else { return nil }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
        close(descriptor)
        return nil
    }
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
    let connected = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard connected == 0 else {
        close(descriptor)
        return nil
    }
    return descriptor
}

func handle(_ line: Data) {
    switch notifierCommand(line) {
    case .post(let request)?:
        _ = request.withUnsafeBytes { raw -> Bool in
            guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return false }
            return postNotification(base, raw.count)
        }
    case .status(let ask)?:
        _ = notificationStatus(ask) { name in send(notifierLine(["type": "status", "status": String(cString: name)])) }
    case nil:
        break
    }
}

/// Read lines until the shell closes the socket, then quit.
func readLines(_ descriptor: Int32) {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 65_536)
    while true {
        let count = read(descriptor, &chunk, chunk.count)
        guard count > 0, buffer.count + count <= 1 << 20 else { break }
        buffer.append(contentsOf: chunk[0..<count])
        while let newline = buffer.firstIndex(of: 0x0A) {
            let line = Data(buffer[buffer.startIndex..<newline])
            buffer.removeSubrange(buffer.startIndex...newline)
            DispatchQueue.main.async { handle(line) }
        }
    }
    DispatchQueue.main.async { exit(0) }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// Before the run loop, so a click that launched the helper is not missed.
guard installNotifications({ json in send(notifierClickLine(String(cString: json))) }) else { exit(2) }

if let path = argument("--socket"), let token = argument("--token"), let descriptor = connectSocket(path) {
    socketDescriptor = descriptor
    send(notifierLine(["type": "hello", "token": token]))
    Thread.detachNewThread { readLines(descriptor) }
} else {
    // Started by a click on an old banner after Bridge quit: nobody to tell.
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) { exit(0) }
}
app.run()
