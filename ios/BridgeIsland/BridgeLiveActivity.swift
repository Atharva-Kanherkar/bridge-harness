import ActivityKit
import BridgeCompanionKit
import SwiftUI
import WidgetKit

/// Bridge on the Dynamic Island: what waits on you on the left, the limit
/// closest to running out on the right. Expanded, every provider's limit.
struct BridgeLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: BridgeActivityAttributes.self) { context in
            LockScreenView(state: context.state, stale: context.isStale)
                .activityBackgroundTint(Color.black.opacity(0.75))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            let state = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Mark(waiting: state.waiting).padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Working(state: state).padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    if let headline = state.headline {
                        Text(headline.title).font(.caption).lineLimit(1)
                    } else {
                        Text("Bridge").font(.caption).foregroundStyle(.secondary)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    if state.limits.isEmpty {
                        Text("No limits to show").font(.caption2).foregroundStyle(.secondary)
                    } else {
                        Limits(limits: Array(state.limits.prefix(4)), dense: true)
                    }
                }
            } compactLeading: {
                Mark(waiting: state.waiting)
            } compactTrailing: {
                if let limit = state.tightest {
                    Text("\(limit.used)%").monospacedDigit().foregroundStyle(limit.tint)
                } else if state.running > 0 {
                    Text("\(state.running)").monospacedDigit()
                }
            } minimal: {
                if state.waiting > 0 {
                    Text("\(state.waiting)").monospacedDigit().foregroundStyle(.orange)
                } else if let limit = state.tightest {
                    Gauge(value: limit.fraction) { EmptyView() }
                        .gaugeStyle(.accessoryCircularCapacity)
                        .tint(limit.tint)
                } else {
                    Mark(waiting: 0)
                }
            }
            .keylineTint(state.tightest?.tint ?? .white)
            .widgetURL(URL(string: "bridge-companion://open"))
        }
    }
}

/// The Bridge mark, or a bell with the count when something waits on you.
struct Mark: View {
    let waiting: Int

    var body: some View {
        if waiting > 0 {
            Label("\(waiting)", systemImage: "bell.badge.fill")
                .labelStyle(.titleAndIcon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.orange)
        } else {
            Image(systemName: "point.3.connected.trianglepath.dotted")
                .foregroundStyle(.white)
        }
    }
}

struct Working: View {
    let state: BridgeActivityAttributes.ContentState

    var body: some View {
        if state.running > 0 {
            Label("\(state.running)", systemImage: "bolt.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
        }
    }
}

struct Limits: View {
    let limits: [Limit]
    let dense: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: dense ? 4 : 8) {
            ForEach(limits) { limit in
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(limit.label).font(.caption.weight(.semibold))
                        Text(limit.window).font(.caption2).foregroundStyle(.secondary)
                        Spacer(minLength: 4)
                        if let resetsAt = limit.resetsAt, resetsAt > Int(Date().timeIntervalSince1970) {
                            Text(Date(timeIntervalSince1970: TimeInterval(resetsAt)), style: .relative)
                                .font(.caption2).foregroundStyle(.secondary).monospacedDigit()
                                .multilineTextAlignment(.trailing)
                        }
                        Text("\(limit.used)%").font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(limit.tint)
                    }
                    ProgressView(value: limit.fraction).tint(limit.tint)
                }
            }
        }
    }
}

struct LockScreenView: View {
    let state: BridgeActivityAttributes.ContentState
    let stale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Mark(waiting: state.waiting)
                Text("Bridge").font(.headline)
                Spacer()
                Text(summary).font(.caption).foregroundStyle(.secondary)
            }
            if let headline = state.headline {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(headline.label).font(.caption.weight(.semibold)).foregroundStyle(headline.needsAction ? .orange : .secondary)
                    Text(headline.title).font(.caption).lineLimit(2)
                }
            }
            if !state.limits.isEmpty {
                Limits(limits: state.limits, dense: false)
            }
            if stale, state.updatedAt > 0 {
                HStack(spacing: 4) {
                    Text("Last heard from your Mac")
                    Text(Date(timeIntervalSince1970: TimeInterval(state.updatedAt)), style: .relative)
                    Text("ago")
                }
                .font(.caption2).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .foregroundStyle(.white)
    }

    private var summary: String {
        switch (state.running, state.waiting) {
        case (0, 0): "All quiet"
        case (let running, 0): "\(running) working"
        case (0, let waiting): "\(waiting) waiting on you"
        case (let running, let waiting): "\(running) working, \(waiting) waiting"
        }
    }
}

extension Limit {
    var tint: Color {
        switch level {
        case .comfortable: .green
        case .tight: .orange
        case .critical: .red
        }
    }
}
