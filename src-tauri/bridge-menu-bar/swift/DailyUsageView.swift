import SwiftUI

// A bar for every recorded day. Choosing a bar reads that day out beneath it;
// choosing it again returns to today. Primitives only, to keep macOS 12.
struct DailyUsageView: View {
    let usage: UsageOverview
    let showCost: Bool
    let showTokens: Bool
    @Binding var selectedDay: String
    let chartMetric: String
    var days: [UsageDay] { usage.daily ?? [] }
    var costChart: Bool { showCost && (!showTokens || chartMetric == "cost") }
    var selected: UsageDay? { days.first { $0.day == selectedDay } }
    func metric(_ day: UsageDay) -> Metric { costChart ? day.usage.costMicrousd : day.usage.tokens }
    var chartDays: [UsageDay] { days.filter { metric($0).current != nil } }
    private let barHeight: CGFloat = 40

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if chartDays.isEmpty {
                Text(emptyLabel).foregroundColor(.secondary).help(emptyHelp)
                    .frame(maxWidth: .infinity, minHeight: days.isEmpty ? nil : barHeight, alignment: .leading)
            } else {
                bars
            }
            HStack(spacing: 8) {
                if let first = days.first { Text(shortDay(first.day)) }
                Spacer(minLength: 8)
                Text(caption).lineLimit(1).layoutPriority(1)
            }.foregroundColor(.secondary).monospacedDigit()
        }
    }

    private var bars: some View {
        let maximum = max(1, chartDays.compactMap { metric($0).current }.max() ?? 1)
        return HStack(alignment: .bottom, spacing: days.count > 20 ? 3 : 4) {
            ForEach(days) { day in
                let value = metric(day).current
                Button(action: { selectedDay = selectedDay == day.day ? "all" : day.day }) {
                    VStack(spacing: 0) {
                        Spacer(minLength: 0)
                        if let value = value {
                            Rectangle()
                                .fill(ProviderStyle.accent(usage.provider).opacity(selected == nil || selectedDay == day.day ? 0.8 : 0.35))
                                .frame(height: max(2, barHeight * min(1, value / maximum)))
                        } else {
                            Text("–").font(.system(size: 8)).foregroundColor(.secondary)
                        }
                    }.frame(maxWidth: .infinity).frame(height: barHeight).contentShape(Rectangle())
                }.buttonStyle(.plain)
                    .help(dayLabel(day)).accessibilityLabel(dayLabel(day))
                    .accessibilityAddTraits(selectedDay == day.day ? .isSelected : [])
            }
        }.accessibilityElement(children: .contain)
            .accessibilityLabel("Daily \(costChart ? "cost" : "token") history")
    }

    private func dayLabel(_ day: UsageDay) -> String {
        "\(shortDay(day.day)): \(costChart ? moneyLabel(metric(day)) : countLabel(metric(day)) + " tokens")"
    }
    // Today until a day is picked, so the line never needs a second row.
    private var caption: String {
        let values = usageSummaryValues(selected?.usage ?? usage.today, showTokens: showTokens, showCost: showCost)
        return "\(selected.map { shortDay($0.day) } ?? "Today") · \(values)"
    }
    private var emptyLabel: String {
        days.isEmpty ? "No daily history recorded" : costChart ? "Cost history unavailable" : "Token history unavailable"
    }
    private var emptyHelp: String {
        days.isEmpty ? "" : costChart ? "Bridge has no current cost values for the recorded days." : "Bridge has no current token totals for the recorded days."
    }
}

/// "2026-12-09" as "Dec 9". Days arrive as local calendar dates, so no zone
/// may move them; anything else is shown as it came.
func shortDay(_ day: String) -> String {
    let parts = day.split(separator: "-").compactMap { Int($0) }
    let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    guard parts.count == 3, (1...12).contains(parts[1]) else { return day }
    return "\(months[parts[1] - 1]) \(parts[2])"
}
