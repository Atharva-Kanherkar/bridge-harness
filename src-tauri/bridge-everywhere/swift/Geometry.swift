import CoreGraphics

/// Where the ghost text goes. Accessibility reports frames from the top-left
/// of the primary display with y growing down; AppKit places windows from its
/// bottom-left with y growing up.
enum OverlayGeometry {
    /// Narrower than this and the ghost text starts on the next line instead.
    static let minimumWrap: CGFloat = 160
    static let maximumWrap: CGFloat = 560

    static func cocoaRect(fromAX rect: CGRect, primaryHeight: CGFloat) -> CGRect {
        CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
    }

    struct Placement: Equatable {
        /// The ghost text block's top-left corner, in AppKit coordinates.
        var topLeft: CGPoint
        var width: CGFloat
        /// The first line starts at the caret; the lines after it at the text's left edge.
        var firstLineIndent: CGFloat
        /// The caret was too close to the right edge: the text starts on the line below.
        var nextLine: Bool
    }

    /// The ghost text starts at the caret and wraps the way the field's own
    /// text does: at the field's right edge, back to where its lines start.
    /// With too little room left on the caret's line it starts on the next
    /// one. `textLeft` and `fieldRight` are nil when the app reports neither.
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

    /// The panel's frame for content of `size` hung from `placement`, kept on screen.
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

    /// The ghost text's size follows the caret's height, within reason.
    static func fontSize(caretHeight: CGFloat) -> CGFloat {
        guard caretHeight.isFinite, caretHeight > 0 else { return 13 }
        return min(max((caretHeight * 0.78).rounded(), 11), 24)
    }

    /// Which screen holds a point: the index into `frames`, or the first screen.
    static func screen(containing point: CGPoint, frames: [CGRect]) -> Int {
        frames.firstIndex { $0.contains(point) } ?? 0
    }
}
