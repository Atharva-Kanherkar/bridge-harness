import SwiftUI

// Presentation-only totals over the backend's existing 30-day snapshot. Missing
// prices are excluded from the known subtotal, never converted to free usage.
struct OverviewSummary {
    let providerCount: Int
    let costProviderCount: Int
    let tokenProviderCount: Int
    let cost: Metric
    let tokens: Metric
    let costPartial: Bool
    let tokensPartial: Bool
    let usesModelCostSubtotal: Bool

    init(_ presentation: Presentation) {
        let providers = presentation.settings.enabledFavoriteProviders
        let periods = providers.map { provider in
            presentation.ownUsage(provider)?.month
        }
        providerCount = providers.count
        func known(_ metric: Metric) -> Bool {
            metric.status != "unavailable" && metric.value.map { $0.isFinite && $0 >= 0 } == true
        }
        func sum(_ metrics: [Metric]) -> Metric {
            let available = metrics.filter(known)
            guard !available.isEmpty else { return .unavailable }
            let total = available.reduce(0) { $0 + ($1.value ?? 0) }
            guard total.isFinite else { return .unavailable }
            return Metric(value: total,
                          source: available.contains { $0.source == "estimated" } ? "estimated" : "measured",
                          status: available.contains { $0.status == "stale" } ? "stale" : "current")
        }
        // The backend can withhold a provider total when any model is unpriced.
        // Its known model costs still form a useful lower bound for this card.
        // Keep that presentation subtotal partial; never overwrite the snapshot
        // or add it to an already available provider total.
        let contributions = periods.map { period -> (cost: Metric, partial: Bool) in
            guard let period = period else { return (.unavailable, false) }
            if known(period.costMicrousd) { return (period.costMicrousd, false) }
            let subtotal = sum(period.models.map { $0.costMicrousd })
            return (subtotal, known(subtotal))
        }
        let costs = contributions.map { $0.cost }
        let counts = periods.compactMap { $0?.tokens }
        costProviderCount = costs.filter(known).count
        tokenProviderCount = counts.filter(known).count
        usesModelCostSubtotal = contributions.contains { $0.partial }
        costPartial = usesModelCostSubtotal || costProviderCount < providers.count || costs.contains { $0.status != "current" }
        tokensPartial = tokenProviderCount < providers.count || counts.contains { $0.status != "current" }
        cost = sum(costs)
        tokens = sum(counts)
    }

    var costLabel: String {
        let value = moneyLabel(cost)
        return costPartial && cost.value != nil && !value.hasPrefix("≈") ? "≈ \(value)" : value
    }
    var tokenLabel: String {
        let value = compactCountLabel(tokens, unit: "tokens")
        return tokensPartial && tokens.value != nil ? "≈ \(value)" : value
    }
}

/// The number a page is about, and the window it covers. The label carries
/// "Estimated", so the amount drops the sign that says the same; a partial
/// total keeps it.
struct UsageHeadline: View {
    let cost: Metric?
    let tokens: Metric?
    var costLabel: String? = nil
    var tokenLabel: String? = nil
    // Usage without a price leads with its tokens instead of an empty amount.
    private var known: Metric? { cost.flatMap { $0.value == nil || $0.status == "unavailable" ? nil : $0 } }
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(Self.title(cost: tokens == nil ? cost : known)).foregroundColor(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if let known = known {
                    headline(costLabel ?? Self.amount(known))
                    if let tokens = tokens { aside(tokenLabel ?? Self.count(tokens)) }
                } else if let tokens = tokens {
                    headline(tokenLabel ?? Self.count(tokens))
                    if cost != nil { aside("No price yet") }
                } else {
                    headline("Unavailable")
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
    private func headline(_ label: String) -> some View {
        Text(label).font(MenuType.headline).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
    }
    private func aside(_ label: String) -> some View {
        Text(label).foregroundColor(.secondary).monospacedDigit().lineLimit(1)
    }

    static func title(cost: Metric?) -> String {
        guard let cost = cost else { return "Tokens · 30 days" }
        return cost.source == "estimated" ? "Estimated API cost · 30 days" : "API cost · 30 days"
    }
    static func amount(_ metric: Metric) -> String {
        let label = moneyLabel(metric)
        return label.hasPrefix("≈ ") ? String(label.dropFirst(2)) : label
    }
    static func count(_ metric: Metric) -> String {
        let label = compactCountLabel(metric, unit: "tokens")
        return label == "Unavailable" ? "Tokens unavailable" : label
    }
}

struct OverviewSummaryCard: View {
    let presentation: Presentation
    var body: some View {
        let summary = OverviewSummary(presentation)
        let settings = presentation.settings
        if summary.providerCount > 0 && (settings.showCost || settings.showTokens) {
            VStack(alignment: .leading, spacing: 4) {
                UsageHeadline(cost: settings.showCost ? summary.cost : nil,
                              tokens: settings.showTokens ? summary.tokens : nil,
                              costLabel: summary.costPartial && summary.cost.value != nil ? summary.costLabel : nil,
                              tokenLabel: summary.tokensPartial && summary.tokens.value != nil ? summary.tokenLabel : nil)
                Text("\(settings.showCost ? summary.costProviderCount : summary.tokenProviderCount) of \(summary.providerCount) providers reporting")
                    .foregroundColor(.secondary)
                if settings.showCost && summary.usesModelCostSubtotal {
                    Text("Known costs only; unpriced usage excluded").foregroundColor(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("overview-usage-spend")
        }
    }
}
