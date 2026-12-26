// The macOS half of scripts/bench-desktop.mjs. Every command prints one line of JSON.
//   running <app>            process ids of the app that are already up
//   window <app> <seconds>   the first window of at least 400 by 300 points
//   idle <app> <seconds>     CPU, wakeups and memory of everything the app is responsible for
//   quit <app> <seconds>     ask it to quit and wait
// Windows are read by their bounds only, never by their pixels or titles.
import AppKit
import Darwin

let arguments = CommandLine.arguments
guard arguments.count >= 3 else { fputs("usage: bench-desktop <command> <app> [seconds]\n", stderr); exit(2) }
let app = arguments[2]
let seconds = arguments.count > 3 ? Double(arguments[3]) ?? 0 : 0

func report(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self))
}

func path(_ pid: Int32) -> String {
    var buffer = [CChar](repeating: 0, count: 4096)
    return proc_pidpath(pid, &buffer, 4096) > 0 ? String(cString: buffer) : ""
}

func parent(_ pid: Int32) -> Int32 {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size ? Int32(info.pbi_ppid) : 0
}

/// macOS starts WebKit's helpers itself, so an app is not their parent. It does
/// record which app they work for, and Activity Monitor groups by the same call.
let responsible: (Int32) -> Int32 = {
    typealias Call = @convention(c) (Int32) -> Int32
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid") else { return { $0 } }
    return unsafeBitCast(symbol, to: Call.self)
}()

func allProcesses() -> [Int32] {
    var pids = [Int32](repeating: 0, count: 8192)
    let count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<Int32>.size))
    return pids.prefix(Int(max(0, count))).filter { $0 > 1 }
}

func belongs(_ pid: Int32) -> Bool {
    var current = pid
    for _ in 0..<32 where current > 1 {
        if path(current).hasPrefix(app + "/") || path(responsible(current)).hasPrefix(app + "/") { return true }
        current = parent(current)
    }
    return false
}

struct Usage { var cpu = 0.0, wakeups = 0.0, memory = 0.0 }

let ticks: Double = {
    var base = mach_timebase_info_data_t()
    mach_timebase_info(&base)
    return Double(base.numer) / Double(base.denom) / 1e9
}()

func usage(_ pid: Int32) -> Usage? {
    var info = rusage_info_v4()
    let read = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V4, $0) }
    }
    guard read == 0 else { return nil }
    return Usage(
        cpu: Double(info.ri_user_time + info.ri_system_time) * ticks,
        wakeups: Double(info.ri_pkg_idle_wkups + info.ri_interrupt_wkups),
        memory: Double(info.ri_phys_footprint) / 1_048_576)
}

func running() -> [NSRunningApplication] {
    NSWorkspace.shared.runningApplications.filter { $0.bundleURL?.path == app }
}

switch arguments[1] {
case "running":
    report(["pids": running().map { Int($0.processIdentifier) }])
case "window":
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let now = Date().timeIntervalSince1970 * 1000
        for window in list where window[kCGWindowLayer as String] as? Int == 0 {
            guard let pid = window[kCGWindowOwnerPID as String] as? Int32,
                  let bounds = window[kCGWindowBounds as String] as? [String: Double],
                  bounds["Width"] ?? 0 >= 400, bounds["Height"] ?? 0 >= 300,
                  path(pid).hasPrefix(app + "/") else { continue }
            report(["at": now, "pid": Int(pid)])
            exit(0)
        }
        usleep(5000)
    }
    report(["error": "no window"])
    exit(1)
case "idle":
    // A process that starts and ends between two looks is missed, so an app
    // that keeps starting short ones costs a little more than this says.
    var last = [Int32: Usage](), total = Usage(), memory = [Double](), seen = Set<Int32>()
    for pid in allProcesses() where belongs(pid) { last[pid] = usage(pid) }
    let started = Date()
    while Date().timeIntervalSince(started) < seconds {
        usleep(500_000)
        var now = 0.0
        for pid in allProcesses() where seen.contains(pid) || belongs(pid) {
            guard let current = usage(pid) else { continue }
            let before = last[pid] ?? Usage()
            total.cpu += max(0, current.cpu - before.cpu)
            total.wakeups += max(0, current.wakeups - before.wakeups)
            now += current.memory
            last[pid] = current
            seen.insert(pid)
        }
        memory.append(now)
    }
    let elapsed = Date().timeIntervalSince(started)
    memory.sort()
    report([
        "cpuPercent": total.cpu / elapsed * 100, "wakeupsPerSecond": total.wakeups / elapsed,
        "memoryMB": memory.isEmpty ? 0 : memory[memory.count / 2], "processes": seen.count,
    ])
case "quit":
    let asked = Date()
    running().forEach { $0.terminate() }
    while !running().isEmpty && Date().timeIntervalSince(asked) < seconds { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
    report(["ms": Date().timeIntervalSince(asked) * 1000, "running": running().count])
default:
    fputs("unknown command \(arguments[1])\n", stderr)
    exit(2)
}
