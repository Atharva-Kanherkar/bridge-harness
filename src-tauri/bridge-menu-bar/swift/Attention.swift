import AppKit

struct AttentionCounts: Decodable, Equatable {
    var total: Int
    var needsYou: Int
}

func attentionLabel(total: Int, needsYou: Int) -> String? {
    guard total > 0 else { return nil }
    let chats = { (count: Int) in count == 1 ? "chat" : "chats" }
    guard needsYou > 0 else { return "\(total) unread \(chats(total))" }
    let waiting = "\(needsYou) \(chats(needsYou)) \(needsYou == 1 ? "needs" : "need") you"
    let rest = total - needsYou
    return rest > 0 ? "\(waiting) · \(rest) unread" : waiting
}

func attentionLabel(_ attention: AttentionCounts?) -> String? {
    attention.flatMap { attentionLabel(total: $0.total, needsYou: $0.needsYou) }
}

func accessibleTitle(_ base: String, attention: AttentionCounts?) -> String {
    attentionLabel(attention).map { "\(base), \($0)" } ?? base
}

func iconWithUnreadDot(_ icon: NSImage) -> NSImage {
    let image = NSImage(size: icon.size, flipped: false) { rect in
        icon.draw(in: rect)
        let diameter = (rect.width * 0.36).rounded()
        let dot = NSRect(x: rect.maxX - diameter, y: rect.maxY - diameter, width: diameter, height: diameter)
        NSGraphicsContext.current?.compositingOperation = .clear
        NSBezierPath(ovalIn: dot.insetBy(dx: -1.5, dy: -1.5)).fill()
        NSGraphicsContext.current?.compositingOperation = .sourceOver
        (icon.isTemplate ? NSColor.black : NSColor.labelColor).setFill()
        NSBezierPath(ovalIn: dot).fill()
        return true
    }
    image.isTemplate = icon.isTemplate
    return image
}
