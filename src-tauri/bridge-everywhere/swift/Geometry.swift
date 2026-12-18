import CoreGraphics
import Foundation

enum OverlayGeometry {
    static let minimumWrap: CGFloat = 160
    static let maximumWrap: CGFloat = 560

    static func cocoaRect(fromAX rect: CGRect, primaryHeight: CGFloat) -> CGRect {
        CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
    }

    struct Placement: Equatable {
        var topLeft: CGPoint
        var width: CGFloat
        var firstLineIndent: CGFloat
        var nextLine: Bool
    }

    static func placement(caret: CGRect, textLeft: CGFloat?, fieldRight: CGFloat?, visible: CGRect) -> Placement {
        let right = min(fieldRight ?? visible.maxX, visible.maxX)
        let left = min(max(textLeft ?? caret.maxX, visible.minX), caret.maxX)
        let room = right - caret.maxX
        if room >= minimumWrap {
            let indent = caret.maxX - left
            return Placement(topLeft: CGPoint(x: left, y: caret.maxY), width: min(right - left, indent + maximumWrap), firstLineIndent: indent, nextLine: false)
        }
        let start = textLeft.map { max($0, visible.minX) } ?? max(right - maximumWrap, visible.minX)
        let width = min(max(right - start, minimumWrap), maximumWrap)
        return Placement(topLeft: CGPoint(x: start, y: caret.minY), width: width, firstLineIndent: 0, nextLine: true)
    }

    static func frame(for placement: Placement, size: CGSize, visible: CGRect) -> CGRect {
        clamp(CGRect(x: placement.topLeft.x, y: placement.topLeft.y - size.height, width: size.width, height: size.height), to: visible)
    }

    static func clamp(_ frame: CGRect, to visible: CGRect) -> CGRect {
        var out = frame
        out.size.width = min(out.width, visible.width)
        out.size.height = min(out.height, visible.height)
        out.origin.x = min(max(out.minX, visible.minX), visible.maxX - out.width)
        out.origin.y = min(max(out.minY, visible.minY), visible.maxY - out.height)
        return out
    }

    static func caret(collapsed: CGRect?, previousCharacter: CGRect?) -> CGRect? {
        if let rect = collapsed, rect.height > 0, rect.height <= 100, rect.width <= 4, rect.origin != .zero { return rect }
        if let rect = previousCharacter, rect.height > 0, rect.height <= 100, rect.width <= rect.height * 1.5, rect.origin != .zero {
            return CGRect(x: rect.maxX, y: rect.minY, width: 1, height: rect.height)
        }
        return nil
    }

    static func caretAfterRun(frame: CGRect, run: String, before: String, after: String) -> CGRect? {
        guard frame.height > 0, frame.height <= 30, frame.width > 0, frame.origin != .zero,
              after.allSatisfy(\.isWhitespace) else { return nil }
        let text = runText(run)
        let line = runText(before.split(separator: "\n", omittingEmptySubsequences: false).last.map(String.init) ?? "")
        guard !text.isEmpty, !text.contains("\n"), line.hasSuffix(text) else { return nil }
        return CGRect(x: frame.maxX, y: frame.minY, width: 1, height: frame.height)
    }

    private static func runText(_ text: String) -> String {
        text.replacingOccurrences(of: "\u{00A0}", with: " ").trimmingCharacters(in: .whitespaces)
    }

    static func fontSize(caretHeight: CGFloat) -> CGFloat {
        guard caretHeight.isFinite, caretHeight > 0 else { return 13 }
        return min(max((caretHeight * 0.78).rounded(), 11), 24)
    }

    static func screen(containing point: CGPoint, frames: [CGRect]) -> Int {
        frames.firstIndex { $0.contains(point) } ?? 0
    }
}
