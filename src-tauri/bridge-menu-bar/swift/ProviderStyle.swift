import AppKit
import SwiftUI

// Adapted from CodexBar at 928166f: provider descriptors and the track/fill
// drawing in UsageProgressBar. Copyright (c) 2026 Peter Steinberger. See
// docs/third-party/CodexBar-LICENSE.txt.
enum ProviderStyle {
    /// Codex has no colour of its own, so its bars are drawn in ink.
    static func accent(_ provider: String) -> Color {
        switch provider {
        case "claude": return Color(red: 217 / 255, green: 119 / 255, blue: 87 / 255)
        case "cursor": return Color(red: 0 / 255, green: 191 / 255, blue: 165 / 255)
        case "opencode": return Color(red: 59 / 255, green: 130 / 255, blue: 246 / 255)
        case "antigravity": return Color(red: 52 / 255, green: 168 / 255, blue: 83 / 255)
        default: return Color(nsColor: .labelColor).opacity(0.85)
        }
    }

    /// A mark keeps ink unless the colour is part of the mark.
    static func mark(_ provider: String) -> Color {
        provider == "claude" ? accent(provider) : Color(nsColor: .labelColor)
    }
}

struct ProviderProgressBar: View {
    // Nil means unavailable, never an observed zero. Bridge supplies the
    // used/remaining direction and retains its fractional percentage labels.
    let fill: Double?
    let provider: String

    var body: some View {
        Canvas { context, size in
            let cornerSize = CGSize(width: size.height / 2, height: size.height / 2)
            let rect = CGRect(origin: .zero, size: size)
            context.clip(to: Path { $0.addRoundedRect(in: rect, cornerSize: cornerSize) })
            context.fill(Path(rect), with: .color(Color(nsColor: .labelColor).opacity(0.1)))
            if let fill = fill, fill.isFinite, fill > 0 {
                let filledRect = CGRect(x: 0, y: 0, width: size.width * min(1, fill), height: size.height)
                let filledPath = Path { $0.addRoundedRect(in: filledRect, cornerSize: cornerSize) }
                context.fill(filledPath, with: .color(ProviderStyle.accent(provider)))
            }
        }
        .frame(height: 4)
        .accessibilityHidden(true)
    }
}
