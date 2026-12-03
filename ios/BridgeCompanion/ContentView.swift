import BridgeCompanionKit
import SwiftUI

struct ContentView: View {
    let store: CompanionStore
    @State private var confirmingDisconnect = false

    var body: some View {
        NavigationStack {
            List {
                switch store.phase {
                case .unpaired: unpaired
                case .pairing: Section { ProgressView("Connecting to your Mac…") }
                case .paired: paired
                }
                if let message = store.message {
                    Section { Text(message).foregroundStyle(.red) }
                }
            }
            .navigationTitle("Bridge")
            .refreshable { await store.refresh() }
        }
    }

    @ViewBuilder private var unpaired: some View {
        Section {
            Text("See your agents' limits on the Dynamic Island, and get Bridge's notifications on this iPhone.")
        }
        Section("Connect") {
            Label("On your Mac, open Bridge Settings and choose iPhone.", systemImage: "1.circle")
            Label("Click Connect iPhone.", systemImage: "2.circle")
            Label("Point this iPhone's Camera at the code, then tap the Bridge link.", systemImage: "3.circle")
        }
    }

    @ViewBuilder private var paired: some View {
        Section {
            LabeledContent("Connected as", value: store.companion?.name ?? "This iPhone")
            if let status = store.status {
                LabeledContent("Working", value: "\(status.running)")
                LabeledContent("Waiting on you", value: "\(status.waiting)")
            }
        }
        if let status = store.status {
            if let headline = status.headline {
                Section(headline.label) { Text(headline.title) }
            }
            if !status.limits.isEmpty {
                Section("Limits") {
                    ForEach(status.limits) { LimitRow(limit: $0) }
                }
            }
        } else {
            Section { Text("Waiting for your Mac. Bridge sends an update when something changes.").foregroundStyle(.secondary) }
        }
        Section {
            if store.liveActivitiesEnabled {
                Button("Show on the Dynamic Island") { store.showOnIsland() }
                    .disabled(store.activityRunning)
            } else {
                Text("Live Activities are off for Bridge. Turn them on in Settings > Bridge.").foregroundStyle(.secondary)
            }
            Button("Disconnect", role: .destructive) { confirmingDisconnect = true }
        }
        .confirmationDialog("Disconnect this iPhone from Bridge?", isPresented: $confirmingDisconnect, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { Task { await store.disconnect() } }
        } message: {
            Text("It stops getting notifications and limits until you connect it again.")
        }
    }
}

struct LimitRow: View {
    let limit: Limit

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(limit.label).font(.headline)
                Text(limit.window).foregroundStyle(.secondary)
                Spacer()
                Text("\(limit.used)%").monospacedDigit().foregroundStyle(limit.tint)
            }
            ProgressView(value: limit.fraction).tint(limit.tint)
            if let reset = limit.resetText(now: .now) {
                Text(reset).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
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
