import AppKit

private final class PendingMenuOperation {
    private var operation: (() -> Void)?

    init(_ operation: @escaping () -> Void) { self.operation = operation }

    func run() {
        precondition(Thread.isMainThread)
        guard let operation = operation else { return }
        self.operation = nil
        operation()
    }
}

enum MenuRunLoop {
    static func schedule(_ operation: @escaping () -> Void) {
        let pending = PendingMenuOperation(operation)
        let runLoop = CFRunLoopGetMain()
        for mode in [RunLoop.Mode.eventTracking, .default] {
            CFRunLoopPerformBlock(runLoop, mode.rawValue as CFString) { pending.run() }
        }
        CFRunLoopWakeUp(runLoop)
    }
}

@_cdecl("bridge_menu_bar_schedule")
public func scheduleMenuBarTask(
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer) -> Void,
    _ context: UnsafeMutableRawPointer
) {
    MenuRunLoop.schedule { callback(context) }
}
