import AppKit
import SwiftUI

enum ProviderStyle {
    static func accent(_ provider: String) -> Color {
        switch provider {
        case "claude": return Color(red: 217 / 255, green: 119 / 255, blue: 87 / 255)
        case "cursor": return Color(red: 0 / 255, green: 191 / 255, blue: 165 / 255)
        case "opencode": return Color(red: 59 / 255, green: 130 / 255, blue: 246 / 255)
        case "antigravity": return Color(red: 52 / 255, green: 168 / 255, blue: 83 / 255)
        default: return Color(nsColor: .labelColor).opacity(0.85)
        }
    }

    static func mark(_ provider: String) -> Color {
        provider == "claude" ? accent(provider) : Color(nsColor: .labelColor)
    }
}

struct ProviderProgressBar: View {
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
