import SwiftUI

// Bridge's app type scale, in the system font the rest of the menu uses.
enum MenuType {
    static let headline = Font.system(size: 24, weight: .semibold)
    static let name = Font.system(size: 13, weight: .semibold)
    static let body = Font.system(size: 12)
    static let value = Font.system(size: 12, weight: .medium)
    static let caption = Font.system(size: 11)
    static let gutter: CGFloat = 16
}

// The card's data comes only from Bridge snapshots; no auth or collection
// lives here. One order everywhere: what it cost, then each provider's limits.
struct MenuCard: View {
    @ObservedObject var state: MenuState
    var body: some View {
        let presentation = state.presentation
        let settings = presentation.settings
        VStack(alignment: .leading, spacing: 14) {
            header(presentation)
            ProviderSwitcher(providers: settings.visibleProviders,
                selection: state.showingOverview ? "overview" : settings.activeProvider ?? "overview",
                onSelect: state.select)
                .frame(width: ProviderSwitcherView.fixedWidth, height: ProviderSwitcherView.rowHeight)
                .padding(.horizontal, -MenuType.gutter)
            if state.showingOverview && settings.visibleProviders.isEmpty {
                if settings.showOverviewSummary ?? true { OverviewSummaryCard(presentation: presentation) }
                emptyState("No favorite providers", "Add a favorite in menu bar settings to see its usage here.", settings: true)
            } else if state.showingOverview {
                overview(presentation)
            } else if let provider = settings.activeProvider, !settings.isProviderEnabled(provider) {
                ProviderTitle(provider: provider, title: providerName(provider), detail: "Disconnected")
                emptyState(nil, "Turn on \(providerName(provider)) in menu bar settings to see its usage.", settings: true)
            } else if let usage = presentation.selectedUsage {
                provider(usage, presentation: presentation)
            } else {
                emptyState(presentation.refreshing ? "Reading provider usage…" : "Usage unavailable",
                           presentation.error ?? "Refresh to read your account limits and recorded token usage.", settings: false)
            }
        }
        .font(MenuType.body)
        .padding(.horizontal, MenuType.gutter).padding(.top, 12).padding(.bottom, 14)
        .frame(width: 350, alignment: .leading)
    }

    // Unread chats sit beside the name and open Bridge, where they are listed.
    // Same height with or without them, so a snapshot never moves an open menu.
    private func header(_ presentation: Presentation) -> some View {
        HStack(spacing: 8) {
            Image(nsImage: MenuController.menuBridgeIcon()).renderingMode(.template).accessibilityHidden(true)
            Text("Bridge").font(MenuType.name)
            Spacer(minLength: 8)
            if let unread = attentionLabel(presentation.attention) {
                Button(action: state.openBridge) {
                    HStack(spacing: 6) {
                        Text(unread).lineLimit(1)
                        MenuChevron()
                    }.foregroundColor(.secondary).contentShape(Rectangle())
                }.buttonStyle(.plain)
                    .accessibilityLabel("\(unread). Open Bridge")
                    .accessibilityIdentifier("menu-unread-chats")
            } else if presentation.refreshing {
                Text("Refreshing…").foregroundColor(.secondary)
            }
        }.frame(height: 20)
    }

    @ViewBuilder private func emptyState(_ title: String?, _ message: String, settings: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let title = title { Text(title).font(MenuType.name) }
            Text(message).foregroundColor(.secondary).fixedSize(horizontal: false, vertical: true)
            if settings {
                Button("Open menu bar settings…", action: state.openSettings)
                    .controlSize(.regular)
                    .padding(.top, 4)
                    .accessibilityIdentifier("menu-open-settings")
            }
        }
    }

    // One provider: its cost and daily bars, its limits, then anything billed
    // to the account and the extra accounts signed in beside it.
    @ViewBuilder private func provider(_ usage: UsageOverview, presentation: Presentation) -> some View {
        let settings = presentation.settings
        let metric = Binding(
            get: { state.historySelection(for: usage.provider).metric },
            set: { state.setHistoryMetric($0, for: usage.provider) })
        if settings.showCost || settings.showTokens {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .top, spacing: 8) {
                    UsageHeadline(cost: settings.showCost ? usage.month.costMicrousd : nil,
                                  tokens: settings.showTokens ? usage.month.tokens : nil)
                    Spacer(minLength: 0)
                    if settings.showHistory ?? true && settings.showCost && settings.showTokens && !(usage.daily ?? []).isEmpty {
                        Picker("History metric", selection: metric) {
                            Text("Tokens").tag("tokens")
                            Text("Cost").tag("cost")
                        }.pickerStyle(.segmented).controlSize(.small).fixedSize().labelsHidden()
                    }
                }
                if settings.showHistory ?? true {
                    DailyUsageView(
                        usage: usage,
                        showCost: settings.showCost,
                        showTokens: settings.showTokens,
                        selectedDay: Binding(
                            get: { state.historySelection(for: usage.provider).day },
                            set: { state.setHistoryDay($0, for: usage.provider) }),
                        chartMetric: metric.wrappedValue)
                        .padding(.top, 10)
                } else {
                    Text("Today · \(usageSummaryValues(usage.today, showTokens: settings.showTokens, showCost: settings.showCost))")
                        .foregroundColor(.secondary).monospacedDigit()
                }
                Text(usage.coverage).font(MenuType.caption).foregroundColor(.secondary)
                    .fixedSize(horizontal: false, vertical: true).padding(.top, 6)
            }
            Divider()
        }
        ProviderTitle(provider: usage.provider, title: usage.title, detail: usage.planLabel)
        if settings.showAccount {
            Text(usage.account ?? accountFallback(usage.provider)).font(MenuType.caption).foregroundColor(.secondary)
                .lineLimit(1).padding(.top, -10)
        }
        ProviderQuotaSection(usage: usage, presentation: presentation, compact: false)
        if settings.showCost, let amounts = usage.accountMetrics, !amounts.isEmpty {
            Divider()
            Text("Account billing").font(MenuType.name)
            ForEach(amounts) { amount in detail(amount.label, moneyLabel(amount.value)) }
        }
        accountSections(presentation.accountUsages(usage.provider), presentation: presentation, compact: false)
    }

    @ViewBuilder func overview(_ presentation: Presentation) -> some View {
        if presentation.settings.showOverviewSummary ?? true {
            OverviewSummaryCard(presentation: presentation)
        }
        ForEach(presentation.settings.visibleProviders, id: \.self) { provider in
            Divider()
            if !presentation.settings.isProviderEnabled(provider) {
                providerLink(provider, title: providerName(provider), detail: "Disconnected", label: "Show disconnected \(providerName(provider)) details")
            } else if let usage = presentation.ownUsage(provider) {
                providerLink(provider, title: usage.title, detail: usage.planLabel, label: "Show \(providerName(provider)) details")
                ProviderQuotaSection(usage: usage, presentation: presentation, compact: true)
                accountSections(presentation.accountUsages(provider), presentation: presentation, compact: true)
            } else {
                ProviderTitle(provider: provider, title: providerName(provider),
                              detail: presentation.refreshing ? "Reading usage…" : "Usage unavailable")
                accountSections(presentation.accountUsages(provider), presentation: presentation, compact: true)
            }
        }
    }

    private func providerLink(_ provider: String, title: String, detail: String?, label: String) -> some View {
        Button(action: { state.select(provider) }) {
            HStack(spacing: 8) {
                ProviderTitle(provider: provider, title: title, detail: detail)
                MenuChevron().foregroundColor(.secondary)
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityLabel(label)
    }
}

/// Each extra account under its provider: its name, the signed-in address,
/// and its own quota bars. Accounts have limits only; history stays with the
/// user's own login.
@ViewBuilder func accountSections(_ accounts: [UsageOverview], presentation: Presentation, compact: Bool) -> some View {
    ForEach(accounts, id: \.title) { account in
        Divider()
        ProviderTitle(provider: account.provider, title: account.title, detail: account.planLabel)
        if presentation.settings.showAccount, let address = account.account {
            Text(address).font(MenuType.caption).foregroundColor(.secondary).lineLimit(1).padding(.top, -10)
        }
        ProviderQuotaSection(usage: account, presentation: presentation, compact: compact)
    }
}

extension UsageOverview {
    var planLabel: String? { plan.map { $0.replacingOccurrences(of: "_", with: " ").capitalized } }
}

/// A provider's mark, its name and one quiet fact beside it.
struct ProviderTitle: View {
    let provider: String
    let title: String
    let detail: String?
    var body: some View {
        HStack(spacing: 8) {
            if let mark = ProviderIcon.image(provider) {
                Image(nsImage: mark).renderingMode(.template).resizable().frame(width: 16, height: 16)
                    .foregroundColor(ProviderStyle.mark(provider)).accessibilityHidden(true)
            }
            Text(title).font(MenuType.name).lineLimit(1)
            Spacer(minLength: 8)
            if let detail = detail { Text(detail).foregroundColor(.secondary).lineLimit(1) }
        }
    }
}

struct MenuChevron: View {
    var body: some View {
        Image(systemName: "chevron.right").font(.system(size: 10, weight: .medium)).accessibilityHidden(true)
    }
}

func detail(_ label: String, _ value: String) -> some View {
    HStack { Text(label).foregroundColor(.secondary); Spacer(); Text(value).monospacedDigit() }
}

struct ProviderQuotaSection: View {
    let usage: UsageOverview
    let presentation: Presentation
    let compact: Bool
    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            VStack(alignment: .leading, spacing: 10) {
                ForEach(usage.windows) { window in
                    QuotaRow(window: window, usage: usage, mode: presentation.settings.quotaDisplayMode ?? "used",
                             date: context.date, failed: presentation.error != nil, showPace: !compact)
                }
                if usage.windows.isEmpty {
                    Text("Account limits unavailable").foregroundColor(.secondary)
                }
                if let error = presentation.error ?? usage.error {
                    Text(error).font(MenuType.caption).foregroundColor(.secondary)
                        .lineLimit(compact ? 2 : nil).fixedSize(horizontal: false, vertical: true).help(error)
                }
                if let footnote = footnote(now: context.date) {
                    Text(footnote).font(MenuType.caption).foregroundColor(.secondary)
                }
            }
        }
    }

    // The overview says when limits were read only once that is old news; a
    // provider's own page always says it, and where the numbers came from.
    private func footnote(now: Date) -> String? {
        guard let observed = usage.observedAt else { return nil }
        let updated = "Updated \(relativeTime(observed, now: now))"
        if compact { return now.timeIntervalSince1970 - Double(observed) >= 600 ? updated : nil }
        return usage.quotaSource.map { "\(updated) · \($0)" } ?? updated
    }
}

/// One limit on one line: what it is, when it resets, how much is gone.
struct QuotaRow: View {
    let window: QuotaWindow
    let usage: UsageOverview
    let mode: String
    let date: Date
    let failed: Bool
    let showPace: Bool
    var body: some View {
        let display = QuotaDisplay(window, usage: usage, mode: mode, now: date, failed: failed)
        let label = quotaLabel(window, provider: usage.provider)
        let pace = showPace ? quotaPace(window, used: display.used, now: date) : nil
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Text(label).lineLimit(1).help(label).layoutPriority(1)
                Spacer(minLength: 0)
                if let reset = window.resetsAt {
                    Text(display.expired ? "Reset passed" : "Resets in \(countdown(reset, now: date))")
                        .font(MenuType.caption).foregroundColor(.secondary).monospacedDigit().lineLimit(1).fixedSize()
                        .help(display.expired ? "Refresh for the current limit" : "")
                }
                Spacer(minLength: 0)
                Text(display.valueLabel).font(MenuType.value).monospacedDigit().lineLimit(1).fixedSize()
                    .help(display.counterpart ?? "")
            }
            ProviderProgressBar(fill: display.fill, provider: usage.provider)
            if let pace = pace {
                Text("Pace: \(pace)").font(MenuType.caption).foregroundColor(.secondary)
                    .help("Estimate relative to evenly distributed use across this quota window; not an additional allowance.")
            }
        }.accessibilityElement(children: .combine)
            .accessibilityValue(display.counterpart ?? "")
    }
}

func countdown(_ timestamp: Int64, now: Date) -> String {
    let minutes = max(1, Int(ceil((Double(timestamp) - now.timeIntervalSince1970) / 60)))
    if minutes >= 1440 {
        let hours = (minutes % 1440) / 60
        return hours == 0 ? "\(minutes / 1440)d" : "\(minutes / 1440)d \(hours)h"
    }
    if minutes >= 60 { return "\(minutes / 60)h \(minutes % 60)m" }
    return "\(minutes)m"
}

func relativeTime(_ timestamp: Int64, now: Date) -> String {
    let seconds = max(0, Int(now.timeIntervalSince1970) - Int(timestamp))
    if seconds < 60 { return "just now" }
    if seconds < 3600 { return "\(seconds / 60)m ago" }
    if seconds < 86400 { return "\(seconds / 3600)h ago" }
    return "\(seconds / 86400)d ago"
}
