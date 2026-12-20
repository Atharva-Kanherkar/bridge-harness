import Foundation

enum EverywhereText {
    static let phraseEnds: Set<Character> = [".", ",", ";", ":", "!", "?", "…"]
    static let wideEnds: Set<Character> = ["。", "，", "、", "；", "：", "！", "？"]
    static let maxPhraseWords = 6

    static func nextPhrase(_ suggestion: String) -> String {
        let chars = Array(suggestion)
        var index = 0
        var words = 0
        var inWord = false
        while index < chars.count {
            let char = chars[index]
            if char.isWhitespace {
                if inWord {
                    inWord = false
                    if words == maxPhraseWords { break }
                }
                index += 1
                continue
            }
            if !inWord {
                inWord = true
                words += 1
            }
            index += 1
            if wideEnds.contains(char) { break }
            if phraseEnds.contains(char), index == chars.count || chars[index].isWhitespace { break }
        }
        return String(chars[..<index])
    }

    static func nextWord(_ suggestion: String) -> String {
        let chars = Array(suggestion)
        var index = 0
        while index < chars.count, chars[index].isWhitespace { index += 1 }
        let start = index
        while index < chars.count, !chars[index].isWhitespace { index += 1 }
        let chunk = String(chars[start..<index])
        let word = chunk.unicodeScalars.contains(where: isIdeographic) ? firstSegmentedWord(chunk) : chunk
        return String(chars[..<start]) + word
    }

    static func firstSegmentedWord(_ text: String) -> String {
        var end: String.Index?
        text.enumerateSubstrings(in: text.startIndex..<text.endIndex, options: [.byWords, .substringNotRequired]) { _, range, _, stop in
            end = range.upperBound
            stop = true
        }
        guard var stop = end else { return text }
        while stop < text.endIndex, text[stop].isPunctuation { stop = text.index(after: stop) }
        return String(text[..<stop])
    }

    static func isIdeographic(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x3040...0x30FF, 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xAC00...0xD7AF, 0xF900...0xFAFF, 0x20000...0x2FA1F:
            return true
        default:
            return false
        }
    }

    static func caretAtWordEnd(before: String, after: String) -> Bool {
        if after.prefix(while: { !$0.isNewline }).contains(where: { !$0.isWhitespace }) { return false }
        guard let last = before.last, !last.isNewline else { return false }
        if before.filter({ !$0.isWhitespace }).count < 3 { return false }
        if last.isWhitespace {
            guard let prior = before.dropLast().last else { return false }
            return !prior.isWhitespace
        }
        return true
    }

    static func sourceLabel(_ apps: [String]) -> String {
        var seen: [String] = []
        for app in apps.map({ $0.trimmingCharacters(in: .whitespaces) }) where !app.isEmpty && !seen.contains(app) {
            seen.append(app)
        }
        switch seen.count {
        case 0: return ""
        case 1: return "From \(seen[0])"
        case 2: return "From \(seen[0]) and \(seen[1])"
        default: return "From \(seen[0]), \(seen[1]) and \(seen.count - 2) more"
        }
    }

    static func ranLine(_ calls: [EverywhereToolCall]) -> String {
        var harnesses: [String] = []
        for call in calls where !harnesses.contains(call.harness) {
            harnesses.append(call.harness)
        }
        return harnesses.map { harness in
            let named = calls.filter { $0.harness == harness }.map { "\($0.app) \($0.tool)\($0.ok ? "" : " (failed)")" }
            return "\(harnessLabel(harness)) ran \(named.joined(separator: ", "))"
        }.joined(separator: "; ")
    }

    static func harnessLabel(_ harness: String) -> String {
        switch harness {
        case "codex": return "Codex"
        case "claude": return "Claude Code"
        case "opencode": return "OpenCode"
        default: return harness
        }
    }

    static func tail(_ text: String, _ limit: Int) -> String {
        text.count <= limit ? text : String(text.suffix(limit))
    }

    static func head(_ text: String, _ limit: Int) -> String {
        text.count <= limit ? text : String(text.prefix(limit))
    }
}
