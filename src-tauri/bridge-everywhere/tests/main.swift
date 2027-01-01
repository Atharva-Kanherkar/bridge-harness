import AppKit
import Foundation

// Deterministic checks of Bridge Everywhere's native rules: no Accessibility,
// event tap, network or onscreen window. Run by scripts/test-everywhere-native.sh.

var failures = 0
func check(_ condition: @autoclosure () -> Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
    if !condition() {
        failures += 1
        print("FAIL \(line): \(message)")
    }
}

/// Arguments: the fixtures folder, then every Everywhere source file to scan.
let fixtures = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? ".")
let scanned = Array(CommandLine.arguments.dropFirst(2))

// MARK: Taking a suggestion a phrase or a word at a time

check(EverywhereText.nextPhrase(" $4,180.00, due December 15.") == " $4,180.00,", "a comma inside a number does not end the phrase; one before a space does")
check(EverywhereText.nextPhrase(" due December 15.") == " due December 15.", "the last phrase runs to its full stop")
check(EverywhereText.nextPhrase("Thanks!\nTom") == "Thanks!", "a phrase ends before a line break")
check(EverywhereText.nextPhrase("\nTom") == "\nTom", "the rest after a line break is the next phrase")
check(EverywhereText.nextPhrase(" one two three four five six seven eight") == " one two three four five six", "an unpunctuated phrase stops after six words")
check(EverywhereText.nextPhrase(" e.g. this") == " e.g.", "a full stop before a space ends the phrase")
check(EverywhereText.nextPhrase(" see https://acme.com/a.b, then") == " see https://acme.com/a.b,", "dots inside a link do not end the phrase")
check(EverywhereText.nextPhrase("我们明天下午三点开会，然后去吃饭。") == "我们明天下午三点开会，", "full-width punctuation ends a phrase without a space")
check(EverywhereText.nextPhrase(" 🎉 great news, all") == " 🎉 great news,", "emoji count as part of the phrase")
check(EverywhereText.nextPhrase("") == "", "an empty suggestion has no phrase")

check(EverywhereText.nextWord(" Thursday, at 3pm") == " Thursday,", "a word keeps the punctuation stuck to it")
check(EverywhereText.nextWord("  at 3pm") == "  at", "leading spaces come with the word")
check(EverywhereText.nextWord(" 👋🏽 hi") == " 👋🏽", "an emoji with a skin tone is one whole word")
check(EverywhereText.nextWord("東京へ行きます。") != "東京へ行きます。", "ideographic text is split into words")
check(EverywhereText.nextWord("東京へ行きます。").hasPrefix("東"), "the first ideographic word starts the text")
check(EverywhereText.nextWord("hello") == "hello", "a single word is taken whole")
check(EverywhereText.nextWord("   ") == "   ", "only spaces: they are all there is")

check(EverywhereText.caretAtWordEnd(before: "The October invoice total was", after: ""), "the end of a word asks")
check(EverywhereText.caretAtWordEnd(before: "The October invoice total was ", after: ""), "one space after a word asks")
check(!EverywhereText.caretAtWordEnd(before: "The total was  ", after: ""), "two spaces do not")
check(!EverywhereText.caretAtWordEnd(before: "The tot", after: "al was"), "inside a word does not")
check(!EverywhereText.caretAtWordEnd(before: "The total", after: " was"), "text after the caret on its line would sit under the ghost text")
check(EverywhereText.caretAtWordEnd(before: "The total", after: "  \nNext line"), "only blanks to the end of the line is the end")
check(!EverywhereText.caretAtWordEnd(before: "Thanks,\n", after: ""), "a fresh line does not")
check(!EverywhereText.caretAtWordEnd(before: "Hi", after: ""), "two letters are too little to go on")

check(EverywhereText.sourceLabel([]) == "", "no sources, no chip")
check(EverywhereText.sourceLabel(["Numbers", "Numbers", " Mail "]) == "From Numbers and Mail", "the chip names each app once")
check(EverywhereText.sourceLabel(["Mail", "Slack", "Linear", "Bridge memory"]) == "From Mail, Slack and 2 more", "the chip counts the rest")

// MARK: Typing text into an app

do {
    let long = "Party tonight 🎉🎉 with 👩‍👩‍👧‍👦 and 🏴󠁧󠁢󠁳󠁣󠁴󠁿 friends, 東京で会いましょう 👋🏽"
    let pieces = EverywhereText.typingPieces(long)
    check(pieces.joined() == long, "the pieces add up to the text")
    check(pieces.allSatisfy { $0.utf16.count <= EverywhereText.typingLimit }, "each piece fits one keyboard event")
    check(pieces.reduce(0) { $0 + $1.count } == long.count, "no piece starts or ends inside a character")
    check(EverywhereText.typingPieces("fifteen letters🎉") == ["fifteen letters", "🎉"], "an emoji on the edge moves to the next piece whole")
    check(EverywhereText.typingPieces("") == [], "nothing to type, nothing typed")
    let stacked = "e" + String(repeating: "\u{0301}", count: 40)
    check(EverywhereText.typingPieces(stacked).joined() == stacked, "a character longer than one event still arrives complete")
}

// MARK: Select all follows the keyboard layout

check(KeyboardLayout.named("com.apple.keylayout.US")?.selectAllKey() == 0, "⌘A on a US keyboard")
check(KeyboardLayout.named("com.apple.keylayout.French")?.selectAllKey() == 12, "⌘A on a French keyboard is where US has Q; code 0 there is ⌘Q")
check(KeyboardLayout.named("com.apple.keylayout.Dvorak")?.selectAllKey() == 0, "⌘A on Dvorak")
check(KeyboardLayout.named("com.apple.keylayout.none-such") == nil, "an unknown layout has no keys")

// MARK: Input methods

let japanese = InputMethod.named("com.apple.inputmethod.Kotoeri.RomajiTyping.Japanese")
let korean = InputMethod.named("com.apple.inputmethod.Korean.2SetKorean")
check(japanese?.composes == true && japanese?.spaceChooses == true, "Japanese composes, and Space picks a candidate")
check(InputMethod.named("com.apple.inputmethod.SCIM.ITABC")?.spaceChooses == true, "so does Chinese")
check(korean?.composes == true && korean?.spaceChooses == false, "Korean composes, and Space confirms")
check(InputMethod.named("com.apple.inputmethod.Kotoeri.RomajiTyping.Roman") == InputMethod.off, "the Latin letters mode of Japanese does not compose")
check(InputMethod.named("com.apple.keylayout.US") == InputMethod.off, "nor does a keyboard layout")

check(KeyTap.kind(36) == .enter && KeyTap.kind(76) == .enter && KeyTap.kind(49) == .space, "both Return keys and Space are told apart")
check(KeyTap.kind(51) == .edit && KeyTap.kind(123) == .edit && KeyTap.kind(0) == .other, "deleting and moving type nothing; a letter does")
check(KeyTap.kind(48) == .tab && KeyTap.kind(53) == .escape, "Tab and Esc")

do {
    // Bridge is in the background while someone types in another app, and
    // AppKit then suspends this center.
    let name = "dev.bridge.everywhere.test.\(getpid())"
    let center = DistributedNotificationCenter.default()
    var heard = 0
    let watch = InputSourceWatch(name: name) { heard += 1 }
    center.suspended = true
    center.postNotificationName(Notification.Name(name), object: nil, userInfo: nil, deliverImmediately: false)
    let limit = Date().addingTimeInterval(5)
    while heard == 0 && Date() < limit { _ = RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05)) }
    center.suspended = false
    withExtendedLifetime(watch) { check(heard == 1, "a change of input source is heard in the background") }
}

do {
    var word = Composition()
    _ = word.key(KeyStroke(kind: .other))
    check(!word.open, "on a plain layout nothing is ever unconfirmed")
    word.use(japanese ?? .off)
    check(!word.key(KeyStroke(kind: .tab)), "Tab with no word open is Everywhere's")
    _ = word.key(KeyStroke(kind: .edit))
    _ = word.key(KeyStroke(kind: .other, command: true))
    check(!word.open, "moving, deleting and shortcuts open no word")
    check(!word.key(KeyStroke(kind: .other)) && word.open, "a letter opens a word")
    for kind in [KeyStroke.Kind.space, .tab, .escape, .edit] {
        check(word.key(KeyStroke(kind: kind)) && word.open, "\(kind) belongs to the open Japanese word")
    }
    check(!word.key(KeyStroke(kind: .modifiers, command: true, option: true)), "Ask's keys still work")
    check(word.key(KeyStroke(kind: .enter)) && !word.open, "Return confirms it, and is the word's own key")
    check(!word.key(KeyStroke(kind: .escape)), "after that Esc is Everywhere's again")
    _ = word.key(KeyStroke(kind: .other))
    word.confirmed()
    check(!word.open, "a click confirms")
    _ = word.key(KeyStroke(kind: .other))
    word.use(korean ?? .off)
    check(!word.open, "changing the input source confirms")
    _ = word.key(KeyStroke(kind: .other))
    _ = word.key(KeyStroke(kind: .space))
    check(!word.open, "Space confirms Korean")
}

do {
    var router = KeyRouter()
    check(router.key(KeyStroke(kind: .tab).asTyping, suggestionShowing: false, now: 0) == RouterResult(consume: false, effects: []), "Tab in an open word reaches the app and is not held")
    router.tabTwiceInserted(now: 1)
    check(router.key(KeyStroke(kind: .escape).asTyping, suggestionShowing: false, now: 2) == RouterResult(consume: false, effects: []), "Esc in an open word undoes nothing")
    check(KeyStroke(kind: .enter).asTyping == KeyStroke(kind: .enter), "other keys are unchanged")
}

// MARK: The key router

func stroke(_ kind: KeyStroke.Kind, shift: Bool = false, command: Bool = false, option: Bool = false, control: Bool = false, repeated: Bool = false) -> KeyStroke {
    KeyStroke(kind: kind, shift: shift, command: command, option: option, control: control, repeated: repeated)
}

do {
    var router = KeyRouter()
    check(router.key(stroke(.tab), suggestionShowing: true, now: 0) == RouterResult(consume: true, effects: [.acceptPhrase]), "Tab takes the next phrase")
    check(router.key(stroke(.tab, shift: true), suggestionShowing: true, now: 0) == RouterResult(consume: true, effects: [.acceptWord]), "Shift+Tab takes one word")
    check(router.key(stroke(.escape), suggestionShowing: true, now: 0) == RouterResult(consume: true, effects: [.dismiss]), "Esc says not now")
    check(router.key(stroke(.other), suggestionShowing: true, now: 0) == RouterResult(consume: false, effects: [.hide]), "typing hides it and reaches the app")
    check(router.key(stroke(.tab, command: true), suggestionShowing: true, now: 0) == RouterResult(consume: false, effects: [.hide]), "⌘Tab switches apps")
    check(router.key(stroke(.tab, option: true), suggestionShowing: false, now: 0) == RouterResult(consume: false, effects: []), "⌥Tab passes through")
    check(router.key(stroke(.tab, control: true), suggestionShowing: false, now: 0) == RouterResult(consume: false, effects: []), "⌃Tab passes through")
    check(router.key(stroke(.modifiers, shift: true), suggestionShowing: true, now: 0) == RouterResult(consume: false, effects: []), "pressing Shift alone keeps the suggestion for Shift+Tab")
}

do {
    var router = KeyRouter()
    check(router.key(stroke(.tab), suggestionShowing: false, now: 10) == RouterResult(consume: true, effects: [.holdTab]), "with nothing showing, the first Tab is held")
    check(router.tick(now: 10.2) == [], "the held Tab waits out the double-Tab window")
    check(router.key(stroke(.tab), suggestionShowing: false, now: 10.3) == RouterResult(consume: true, effects: [.tabTwice]), "a second Tab within 350 ms is Tab twice")
    check(router.heldTabAt == nil, "Tab twice releases the hold")

    check(router.key(stroke(.tab), suggestionShowing: false, now: 20) == RouterResult(consume: true, effects: [.holdTab]), "hold again")
    check(router.tick(now: 20.36) == [.resendTab], "a lone Tab is re-sent after the window")
    check(router.tick(now: 20.5) == [], "and only once")

    _ = router.key(stroke(.tab), suggestionShowing: false, now: 30)
    check(router.key(stroke(.other), suggestionShowing: false, now: 30.1) == RouterResult(consume: true, effects: [.resendTab, .replay]), "a key typed during the hold goes after the held Tab, in order")
    _ = router.key(stroke(.tab), suggestionShowing: false, now: 40)
    check(router.key(stroke(.tab, shift: true), suggestionShowing: false, now: 40.1) == RouterResult(consume: true, effects: [.resendTab, .replay]), "Shift+Tab during the hold is not Tab twice")
}

do {
    let nothing = RouterResult(consume: true, effects: [])
    let passes = RouterResult(consume: false, effects: [])
    var router = KeyRouter()
    _ = router.key(stroke(.tab), suggestionShowing: true, now: 0)
    check(router.key(stroke(.tab, repeated: true), suggestionShowing: true, now: 0.5) == nothing, "a held Tab takes one phrase, not one per repeat")
    check(router.key(stroke(.tab, repeated: true), suggestionShowing: false, now: 0.9) == nothing, "still held after the suggestion is gone, it starts nothing")
    check(router.key(stroke(.tab), suggestionShowing: true, now: 1.5) == RouterResult(consume: true, effects: [.acceptPhrase]), "pressed again, it takes the next phrase")

    router = KeyRouter()
    _ = router.key(stroke(.escape), suggestionShowing: true, now: 0)
    check(router.key(stroke(.escape, repeated: true), suggestionShowing: false, now: 0.5) == nothing, "a held Esc that hid a suggestion does not reach the app")
    check(router.key(stroke(.escape), suggestionShowing: false, now: 1) == passes, "the next Esc does")

    router = KeyRouter()
    _ = router.key(stroke(.tab), suggestionShowing: false, now: 10)
    check(router.key(stroke(.tab, repeated: true), suggestionShowing: false, now: 10.25) == nothing, "a repeat inside the double-Tab window is not Tab twice")
    check(router.tick(now: 10.36) == [.resendTab], "the held Tab goes through")
    check(router.key(stroke(.tab, repeated: true), suggestionShowing: false, now: 10.4) == passes, "and then repeats in the app as usual")

    router = KeyRouter()
    router.tabTwiceEnabled = false
    _ = router.key(stroke(.tab), suggestionShowing: false, now: 20)
    check(router.key(stroke(.tab, repeated: true), suggestionShowing: false, now: 20.5) == passes, "a Tab that was the app's repeats in the app")
    check(router.key(stroke(.other, repeated: true), suggestionShowing: true, now: 21) == RouterResult(consume: false, effects: [.hide]), "a held letter types over a suggestion like any other")
}

do {
    let nothing = RouterResult(consume: true, effects: [])
    let hold = RouterResult(consume: true, effects: [.holdTab])
    var router = KeyRouter()
    router.suggestionTaken(now: 10)
    check(router.key(stroke(.tab), suggestionShowing: false, now: 10.2) == nothing, "one Tab too many does nothing")
    check(router.key(stroke(.tab), suggestionShowing: false, now: 10.4) == nothing, "nor do two: no Tab twice")
    check(router.key(stroke(.tab, shift: true), suggestionShowing: false, now: 10.45) == nothing, "nor Shift+Tab")
    check(router.key(stroke(.tab), suggestionShowing: false, now: 10.5) == hold, "half a second later Tab is Tab again")

    router = KeyRouter()
    router.suggestionTaken(now: 20)
    check(router.key(stroke(.other), suggestionShowing: false, now: 20.1) == RouterResult(consume: false, effects: []), "typing on is never held up")
    check(router.key(stroke(.tab), suggestionShowing: false, now: 20.2) == hold, "and ends the wait")

    router = KeyRouter()
    router.suggestionTaken(now: 30)
    router.movedOn()
    check(router.key(stroke(.tab), suggestionShowing: false, now: 30.1) == hold, "so does a click or another app")
}

do {
    var router = KeyRouter()
    router.tabTwiceInserted(now: 100)
    router.movedOn()
    check(router.key(stroke(.escape), suggestionShowing: false, now: 101) == RouterResult(consume: false, effects: []), "after a click or in another app, Esc is the app's and undoes nothing")
    _ = router.key(stroke(.tab), suggestionShowing: false, now: 200)
    router.movedOn()
    check(router.tick(now: 200.4) == [], "a held Tab is not sent to the new place")
}

do {
    var router = KeyRouter()
    router.tabTwiceEnabled = false
    check(router.key(stroke(.tab), suggestionShowing: false, now: 0) == RouterResult(consume: false, effects: []), "with Tab twice off, Tab is the app's")
    check(router.key(stroke(.tab), suggestionShowing: true, now: 0) == RouterResult(consume: true, effects: [.acceptPhrase]), "Tab still takes a suggestion")
}

do {
    var router = KeyRouter()
    router.tabTwiceInserted(now: 100)
    check(router.key(stroke(.escape), suggestionShowing: false, now: 104) == RouterResult(consume: true, effects: [.undo]), "Esc within 5 s undoes Tab twice")
    router.tabTwiceInserted(now: 200)
    check(router.key(stroke(.escape), suggestionShowing: false, now: 205.5) == RouterResult(consume: false, effects: []), "after 5 s Esc is the app's")
    router.tabTwiceInserted(now: 300)
    _ = router.key(stroke(.other), suggestionShowing: false, now: 301)
    check(router.key(stroke(.escape), suggestionShowing: false, now: 302) == RouterResult(consume: false, effects: []), "typing after Tab twice ends the undo window")
    router.tabTwiceInserted(now: 400)
    _ = router.tick(now: 406)
    check(!router.undoOpen, "the undo window closes on the clock")
}

do {
    var router = KeyRouter()
    check(router.key(stroke(.modifiers, command: true), suggestionShowing: false, now: 0) == RouterResult(consume: false, effects: []), "⌘ alone is nothing yet")
    check(router.key(stroke(.modifiers, command: true, option: true), suggestionShowing: false, now: 0.05) == RouterResult(consume: false, effects: [.armAsk]), "⌥⌘ arms Ask")
    check(router.tick(now: 0.3) == [], "Ask waits for the hold")
    check(router.tick(now: 0.41) == [.openAsk], "held 350 ms, Ask opens")

    _ = router.key(stroke(.modifiers, command: true, option: true), suggestionShowing: false, now: 10)
    check(router.key(stroke(.modifiers, command: true), suggestionShowing: false, now: 10.1) == RouterResult(consume: false, effects: [.cancelAsk]), "letting go early cancels Ask")
    check(router.tick(now: 11) == [], "a cancelled Ask never opens")

    _ = router.key(stroke(.modifiers, command: true, option: true), suggestionShowing: false, now: 20)
    check(router.key(stroke(.other, command: true, option: true), suggestionShowing: false, now: 20.1) == RouterResult(consume: false, effects: [.cancelAsk]), "⌥⌘ with a key is a shortcut, not Ask")
    check(router.tick(now: 21) == [], "the shortcut never opens Ask")

    check(router.key(stroke(.modifiers, shift: true, command: true, option: true), suggestionShowing: false, now: 30) == RouterResult(consume: false, effects: []), "⇧⌥⌘ is not the Ask chord")
    router.askEnabled = false
    check(router.key(stroke(.modifiers, command: true, option: true), suggestionShowing: false, now: 40) == RouterResult(consume: false, effects: []), "with Ask off the chord does nothing")
}

// MARK: Appshots: both Option keys

func options(left: Bool, right: Bool, command: Bool = false, shift: Bool = false, control: Bool = false) -> KeyStroke {
    KeyStroke(kind: .modifiers, shift: shift, command: command, option: left || right, control: control, leftOption: left, rightOption: right)
}

do {
    var keys = AppshotKeys()
    check(!keys.key(options(left: true, right: false)), "one Option down does nothing yet")
    check(!keys.key(options(left: true, right: true)), "both down waits for the release")
    check(!keys.key(options(left: false, right: true)), "one released keeps the press")
    check(keys.key(options(left: false, right: false)), "left then right, released: one appshot")
    check(keys.state == .idle, "ready for the next press")

    check(!keys.key(options(left: false, right: true)) && !keys.key(options(left: true, right: true)), "right first")
    check(keys.key(options(left: false, right: false)), "right then left fires too, and both released at once")

    check(!keys.key(options(left: true, right: false)), "left alone")
    check(!keys.key(options(left: false, right: false)), "a single Option tap never fires")
    check(!keys.key(options(left: true, right: false)) && !keys.key(options(left: false, right: false)), "a second tap of the same Option never fires")

    _ = keys.key(options(left: true, right: true))
    check(!keys.key(stroke(.other, option: true)), "a key between")
    check(!keys.key(options(left: false, right: false)), "⌥ with a key is a shortcut, not an appshot")

    _ = keys.key(options(left: true, right: false))
    _ = keys.key(stroke(.other, option: true))
    _ = keys.key(options(left: true, right: true))
    check(!keys.key(options(left: false, right: false)), "a key typed before the second Option cancels the press")

    _ = keys.key(options(left: true, right: true))
    keys.click()
    check(!keys.key(options(left: false, right: false)), "a click while both are down is a ⌥-click")

    _ = keys.key(options(left: true, right: true))
    _ = keys.key(options(left: true, right: true, command: true))
    check(!keys.key(options(left: false, right: false)), "⌘ joining the press cancels it")
    _ = keys.key(options(left: true, right: true, shift: true))
    check(!keys.key(options(left: false, right: false)), "⇧ with both Options is not an appshot")
    _ = keys.key(options(left: true, right: true, control: true))
    check(!keys.key(options(left: false, right: false)), "⌃ with both Options is not an appshot")

    _ = keys.key(options(left: true, right: false, command: true))
    _ = keys.key(options(left: true, right: true, command: true))
    _ = keys.key(options(left: true, right: true))
    check(!keys.key(options(left: false, right: false)), "⌥⌘ for Ask never turns into an appshot")

    _ = keys.key(options(left: true, right: true))
    check(keys.key(options(left: false, right: false)), "the next clean press fires again")
    check(!keys.key(options(left: false, right: false)), "a second release with nothing down does not fire twice")

    keys.click()
    check(keys.state == .idle, "a click with no Option down changes nothing")
    _ = keys.key(options(left: true, right: true))
    keys.reset()
    check(!keys.key(options(left: false, right: false)), "reset drops a press in progress")

    var router = KeyRouter()
    router.askEnabled = true
    check(router.key(options(left: true, right: true), suggestionShowing: false, now: 50) == RouterResult(consume: false, effects: []), "the Ask router ignores both Options alone")
}

check(EverywhereMode.tabTwice(text: "", selected: "") == .write, "an empty field gets a whole reply")
check(EverywhereMode.tabTwice(text: " \n ", selected: "") == .write, "a field of blanks is empty")
check(EverywhereMode.tabTwice(text: "call tom re invoice", selected: "") == .expand, "notes are expanded")
check(EverywhereMode.tabTwice(text: "we cant ship friday", selected: "cant ship") == .rewrite, "a selection is rewritten")

// MARK: Appshots: which window is captured

do {
    let frame = CGRect(x: 100, y: 80, width: 900, height: 700)
    let windows = [
        AppshotWindowInfo(number: 1, pid: 9, layer: 0, bounds: CGRect(x: 0, y: 0, width: 300, height: 200)),
        AppshotWindowInfo(number: 2, pid: 42, layer: 3, bounds: CGRect(x: 0, y: 0, width: 40, height: 20)),
        AppshotWindowInfo(number: 3, pid: 42, layer: 0, bounds: CGRect(x: 0, y: 0, width: 600, height: 400)),
        AppshotWindowInfo(number: 4, pid: 42, layer: 0, bounds: CGRect(x: 101, y: 79.5, width: 899, height: 701)),
        AppshotWindowInfo(number: 5, pid: 42, layer: 0, bounds: CGRect(x: 0, y: 0, width: 0, height: 0)),
    ]
    check(Appshot.pick(windows, pid: 42, frame: frame)?.number == 4, "the window at the focused window's frame, within rounding")
    check(Appshot.pick(windows, pid: 42, frame: CGRect(x: 500, y: 500, width: 10, height: 10))?.number == 3, "no frame match: the app's frontmost ordinary window")
    check(Appshot.pick(windows, pid: 42, frame: nil)?.number == 3, "no frame: the frontmost ordinary window")
    check(Appshot.pick([windows[1]], pid: 42, frame: nil)?.number == 2, "only a panel: that panel")
    check(Appshot.pick(windows, pid: 7, frame: frame) == nil, "never another app's window")
    check(Appshot.pick([windows[4]], pid: 42, frame: nil) == nil, "an empty window is not captured")
}

// MARK: Overlay geometry

check(OverlayGeometry.cocoaRect(fromAX: CGRect(x: 100, y: 50, width: 2, height: 18), primaryHeight: 1000) == CGRect(x: 100, y: 932, width: 2, height: 18), "Accessibility's top-left frame becomes AppKit's bottom-left frame")
do {
    let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)
    let caret = CGRect(x: 300, y: 560, width: 2, height: 18)
    let roomy = OverlayGeometry.placement(caret: caret, textLeft: 210, fieldRight: 800, visible: visible)
    check(roomy == .init(topLeft: CGPoint(x: 210, y: 578), width: 590, firstLineIndent: 92, nextLine: false), "ghost text starts at the caret and wraps back to where the field's lines start")
    let tight = OverlayGeometry.placement(caret: CGRect(x: 760, y: 560, width: 2, height: 18), textLeft: 210, fieldRight: 800, visible: visible)
    check(tight == .init(topLeft: CGPoint(x: 210, y: 560), width: 560, firstLineIndent: 0, nextLine: true), "near the edge it starts on the next line at the text's left edge")
    let noField = OverlayGeometry.placement(caret: caret, textLeft: nil, fieldRight: nil, visible: visible)
    check(noField == .init(topLeft: CGPoint(x: 302, y: 578), width: OverlayGeometry.maximumWrap, firstLineIndent: 0, nextLine: false), "without a field frame it hangs from the caret and wraps at the cap")
    let corner = OverlayGeometry.placement(caret: CGRect(x: 1400, y: 560, width: 2, height: 18), textLeft: nil, fieldRight: nil, visible: visible)
    check(corner.nextLine && corner.topLeft.x == 1440 - OverlayGeometry.maximumWrap, "at the screen's edge with no field it moves left onto the screen")
    let low = OverlayGeometry.frame(for: .init(topLeft: CGPoint(x: 1400, y: 20), width: 300, firstLineIndent: 0, nextLine: false), size: CGSize(width: 300, height: 60), visible: visible)
    check(visible.contains(low), "a panel near a corner is pulled back on screen")
    check(low == CGRect(x: 1140, y: 0, width: 300, height: 60), "clamped to the visible frame's edges")
    let huge = OverlayGeometry.clamp(CGRect(x: -50, y: -50, width: 5000, height: 5000), to: visible)
    check(huge == visible, "a panel larger than the screen is cut to it")
    let second = CGRect(x: 1440, y: 0, width: 1920, height: 1080)
    check(OverlayGeometry.screen(containing: CGPoint(x: 2000, y: 500), frames: [visible, second]) == 1, "the caret's screen is found")
    check(OverlayGeometry.screen(containing: CGPoint(x: -10, y: -10), frames: [visible, second]) == 0, "off every screen, the first one")
    check(OverlayGeometry.fontSize(caretHeight: 18) == 14, "ghost text follows the caret's size")
    check(OverlayGeometry.fontSize(caretHeight: 0) == 13 && OverlayGeometry.fontSize(caretHeight: 400) == 24, "within limits")
}

// MARK: A caret where the app reports none (Chromium rich text, editable pages)

do {
    let caret = CGRect(x: 300, y: 560, width: 0, height: 18)
    let element = CGRect(x: 120, y: 560, width: 195, height: 18)
    let character = CGRect(x: 292, y: 561, width: 8, height: 16)
    check(OverlayGeometry.caret(collapsed: caret, previousCharacter: nil) == caret, "a caret-sized empty range is the caret")
    check(OverlayGeometry.caret(collapsed: element, previousCharacter: character) == CGRect(x: 300, y: 561, width: 1, height: 16), "a whole element is no caret: the character before it places it")
    check(OverlayGeometry.caret(collapsed: element, previousCharacter: element) == nil, "a whole element for both is no caret")
    check(OverlayGeometry.caret(collapsed: CGRect(x: 0, y: 982, width: 0, height: 0), previousCharacter: nil) == nil, "Chromium's empty answer is no caret")
    check(OverlayGeometry.caret(collapsed: nil, previousCharacter: nil) == nil, "no bounds, no caret")

    let run = CGRect(x: 120, y: 560, width: 180, height: 18)
    check(OverlayGeometry.caretAfterRun(frame: run, run: "Thanks for the update, I will", before: "Thanks for the update, I will", after: "") == CGRect(x: 300, y: 560, width: 1, height: 18), "one line that ends the draft puts the caret at its right edge")
    check(OverlayGeometry.caretAfterRun(frame: run, run: "I do not know\u{00A0}", before: "Hi Tom,\nMost importantly, I do not know ", after: "\n") != nil, "only the caret's line counts, and no-break spaces are spaces")
    check(OverlayGeometry.caretAfterRun(frame: CGRect(x: 120, y: 560, width: 400, height: 44), run: "a sentence long enough to wrap", before: "a sentence long enough to wrap", after: "") == nil, "a run on two lines is no caret")
    check(OverlayGeometry.caretAfterRun(frame: run, run: "Thanks for the update", before: "Thanks for the update, I will", after: "") == nil, "a run that does not end the draft is no caret")
    check(OverlayGeometry.caretAfterRun(frame: run, run: "Thanks", before: "Thanks", after: "\n\nThanks") == nil, "text after the caret: the last run may be another line")
    check(OverlayGeometry.caretAfterRun(frame: run, run: "   ", before: "Thanks ", after: "") == nil, "a blank run is no caret")
}

// MARK: Mail and other editable pages

do {
    var asked = 0
    func ancestor(_ answer: FieldChoice.Ancestor?) -> () -> FieldChoice.Ancestor? {
        { asked += 1; return answer }
    }
    check(FieldChoice.choose(focusedIsText: true, focusedRole: "AXTextArea", ancestor: ancestor(.other)) == .focused && asked == 0, "an ordinary text field is unchanged and costs no extra calls")
    check(FieldChoice.choose(focusedIsText: false, focusedRole: "AXWebArea", ancestor: ancestor(.thePage)) == .page, "a page editable as a whole is read as a page field")
    check(FieldChoice.choose(focusedIsText: false, focusedRole: "AXWebArea", ancestor: ancestor(.textField)) == .ancestor, "a contenteditable element holding the caret is the field")
    check(FieldChoice.choose(focusedIsText: false, focusedRole: "AXWebArea", ancestor: ancestor(.other)) == .none, "an editable ancestor that is no text field is no field")
    check(FieldChoice.choose(focusedIsText: false, focusedRole: "AXWebArea", ancestor: ancestor(nil)) == .none, "a read-only page is no field")
    asked = 0
    check(FieldChoice.choose(focusedIsText: false, focusedRole: "AXButton", ancestor: ancestor(.thePage)) == .none && asked == 0, "anything else is no field, without asking")

    check(PageText.draftEnd(after: "\n\nOn Dec 5, 2026, Tom wrote:\n\n> hi") == 0, "the quoted message is not the draft")
    check(PageText.draftEnd(after: "rest\nmore\n\nquote") == 9, "the draft runs to the first blank line")
    check(PageText.draftEnd(after: "rest\n \u{00A0}\nquote") == 4, "a line of spaces is blank")
    check(PageText.draftEnd(after: "") == 0 && PageText.draftEnd(after: "\n") == 0, "nothing after the caret")
    check(PageText.draftEnd(after: "abc") == 3 && PageText.draftEnd(after: "abc  \n") == 3, "with no blank line, the end less trailing blanks")

    let mail = PageText.fieldText(
        caret: 32, selectionLength: 0, before: "Most importantly, I do not know\u{00A0}", selected: "",
        after: "\n\nOn Dec 5, 2026, Tom wrote:\n\n> the deltas carry null")
    check(mail.before == "Most importantly, I do not know " && mail.after == "" && mail.length == 32, "Mail's draft: no-break spaces read as spaces, the quote cut off")
    check(mail.selection == NSRange(location: 32, length: 0), "offsets count from the page's start")
    check(EverywhereText.caretAtWordEnd(before: mail.before, after: mail.after), "Mail's draft asks for a suggestion")
    let middle = PageText.fieldText(caret: 4, selectionLength: 3, before: "Hey ", selected: "Tom", after: ", see below\n\nquote")
    check(middle.selected == "Tom" && middle.after == ", see below" && middle.length == 18, "a selection and the rest of its paragraph")
    let long = PageText.fieldText(caret: 5000, selectionLength: 0, before: String(repeating: "a", count: 5000), selected: "", after: "")
    check(long.before.count == FieldText.beforeLimit && long.length == 5000, "the same limits as other fields")

    let atLimit = String(repeating: "a", count: 2000)
    check(PageText.fullDraft(atLimit + "\n\nOn Dec 5, Tom wrote:", caretEnd: 0, limit: 2000, truncated: true) == atLimit, "a draft right at the expand limit before a blank line still expands")
    check(PageText.fullDraft(atLimit + "b\n\nquote", caretEnd: 0, limit: 2000, truncated: true) == nil, "one character past the expand limit is refused")
    check(PageText.fullDraft(atLimit, caretEnd: 0, limit: 2000, truncated: true) == nil, "a truncated read with no blank line is refused")
    let afterCaret = String(repeating: "x", count: 700)
    check(PageText.fullDraft(afterCaret + "\n\nquote", caretEnd: 0, limit: 2000, truncated: false) == afterCaret, "a draft with more than 500 characters after the caret stays whole")
}

// MARK: Electron apps are asked for their text once

do {
    let slack = URL(fileURLWithPath: "/Applications/Slack.app")
    let present: Set<String> = ["/Applications/Slack.app/Contents/Frameworks/Electron Framework.framework"]
    check(ElectronAccess.isElectron(bundleURL: slack, exists: present.contains), "an app bundling Electron's framework is Electron")
    check(!ElectronAccess.isElectron(bundleURL: URL(fileURLWithPath: "/System/Applications/Mail.app"), exists: present.contains), "Mail is not")
    check(!ElectronAccess.isElectron(bundleURL: nil, exists: { _ in true }), "no bundle, no Electron")

    var access = ElectronAccess()
    var looked = 0
    var enabled = 0
    func electron(_ answer: Bool) -> Bool { looked += 1; return answer }
    let ok: (pid_t) -> Bool = { _ in enabled += 1; return true }
    let fail: (pid_t) -> Bool = { _ in enabled += 1; return false }
    check(!access.ask(pid: 500, readable: false, electron: electron(true), own: 1, enable: ok) && looked == 0 && enabled == 0, "an app Everywhere may not read is never asked, and not even looked at")
    check(!access.ask(pid: 500, readable: true, electron: electron(true), own: 1, enable: fail) && enabled == 1, "a failed enable attempt is not cached")
    check(access.ask(pid: 500, readable: true, electron: electron(true), own: 1, enable: ok) && enabled == 2, "a readable Electron app is retried after failure and asked")
    check(!access.ask(pid: 500, readable: true, electron: electron(true), own: 1, enable: ok) && enabled == 2, "never twice after it accepts: Electron would wait two seconds more")
    check(!access.ask(pid: 1, readable: true, electron: electron(true), own: 1, enable: ok), "never Bridge itself")
    check(!access.ask(pid: 501, readable: true, electron: electron(false), own: 1, enable: ok), "an app that is not Electron is not asked")
    check(access.ask(pid: 501, readable: true, electron: electron(true), own: 1, enable: ok), "a refusal for one reason does not stick")
    access.forget(500)
    check(access.ask(pid: 500, readable: true, electron: electron(true), own: 1, enable: ok), "a process number that comes back after a quit is asked again")
}

// MARK: Why nothing appeared: the last try

do {
    let noon = Date(timeIntervalSince1970: 1_796_472_000)
    let tried = EverywhereLastTry(app: "Mail", outcome: .noCaret, at: noon)
    let object = (try? JSONSerialization.jsonObject(with: tried.json ?? Data())) as? [String: Any] ?? [:]
    check(object["app"] as? String == "Mail" && object["outcome"] as? String == "no_caret" && (object["atMs"] as? NSNumber)?.int64Value == 1_796_472_000_000, "the last try's JSON names the app, the outcome and when")
    check(object["detail"] == nil && Set(object.keys) == ["app", "outcome", "atMs"], "nothing else: no draft text has a place in it")
    let words = ["suggested", "nothing_to_suggest", "no_field", "no_caret", "not_read", "composing", "error"]
    check(words.allSatisfy { EverywhereLastTry.Outcome(rawValue: $0) != nil }, "every outcome Settings words has a native twin")
    let failed = EverywhereLastTry(app: "", outcome: .error, detail: String(repeating: "x", count: 900), at: noon)
    check(failed.app == "Unknown app" && failed.detail?.count == EverywhereLastTry.detailLimit, "an error's message is cut short, and an app always has a name")
    let decoded = try? JSONDecoder().decode(EverywhereLastTry.self, from: failed.json ?? Data())
    check(decoded == failed, "the last try round-trips")
    var checkedWindow = 0
    check(EverywhereLastTry.missingFieldOutcome(appReadable: false, windowReadable: { checkedWindow += 1; return true }) == .notRead && checkedWindow == 0, "an off or skipped app reports not_read without querying its window")
    check(EverywhereLastTry.missingFieldOutcome(appReadable: true, windowReadable: { checkedWindow += 1; return false }) == .notRead && checkedWindow == 1, "a private window reports not_read")
    check(EverywhereLastTry.missingFieldOutcome(appReadable: true, windowReadable: { checkedWindow += 1; return true }) == .noField && checkedWindow == 2, "a readable app with no text field reports no_field")
    let lib = scanned.first { $0.hasSuffix("src/lib.rs") }.flatMap { try? String(contentsOfFile: $0, encoding: .utf8) } ?? ""
    check(lib.contains("pub const SUPERSEDED: &str = \"\(EverywhereController.superseded)\";"), "an overtaken suggestion is the host's own refusal, not an error to show")
}

// MARK: The policy mirror agrees with core

do {
    let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: fixtures.appendingPathComponent("everywhere-policy.json"))) as! [String: Any]
    let policy = try JSONDecoder().decode(EverywherePolicy.self, from: JSONSerialization.data(withJSONObject: fixture["policy"]!))
    let settings = try JSONDecoder().decode(EverywhereNativeSettings.self, from: JSONSerialization.data(withJSONObject: fixture["settings"]!))
    let config = EverywhereConfig(settings: settings, policy: policy)
    let cases = fixture["cases"] as! [[String: Any]]
    check(cases.count >= 12, "the fixture has its cases")
    for item in cases {
        let access = config.access(
            bundleId: item["bundleId"] as! String,
            windowTitle: item["windowTitle"] as! String,
            role: item["role"] as! String,
            subrole: item["subrole"] as? String)
        check(access.rawValue == item["access"] as! String, "policy: \(item["why"] as! String) (got \(access.rawValue))")
    }
    check(config.remembersText(.remember) && !config.remembersText(.suggest), "shared capture keeps text only from apps set to remember")
    var everything = config
    everything.settings.captureLevel = "everything"
    check(everything.remembersText(.suggest) && !everything.remembersText(.skip) && !everything.remembersText(.off), "everything keeps text from every readable app")
    var titles = config
    titles.settings.captureLevel = "titles"
    check(!titles.remembersText(.remember), "titles only keeps no text")

    var paused = config
    paused.settings.paused = true
    paused.settings.pausedUntil = "2026-12-05T13:00:00.000Z"
    let noon = EverywhereConfig.parseDate("2026-12-05T12:00:00Z")!
    check(paused.pausedNow(noon) && !paused.active(noon), "paused until one o'clock is paused at noon")
    check(!paused.pausedNow(noon.addingTimeInterval(7200)), "and over by two")
    paused.settings.pausedUntil = nil
    check(paused.pausedNow(noon.addingTimeInterval(1e7)), "a pause with no end lasts until resumed")
    var snapshot: [String: Any] = ["settings": fixture["settings"]!, "policy": fixture["policy"]!, "knownApps": [], "configured": true]
    snapshot["extra"] = "ignored"
    let snapshotData = try JSONSerialization.data(withJSONObject: snapshot)
    check(EverywhereConfig.decode(snapshotData) == config, "the host's whole snapshot decodes, extra fields and all")

    check(!config.appshotsOn, "an older host's settings, with no appshots field, leave Appshots off")
    var shots = config
    shots.settings.appshots = true
    shots.settings.enabled = false
    check(shots.appshotsOn && !shots.active(noon), "Appshots works with Everywhere off")
    check(shots.appshotRefusal(bundleId: "com.1password.1password", windowTitle: "Vault") != nil, "a password manager is never captured")
    check(shots.appshotRefusal(bundleId: "com.google.Chrome", windowTitle: "New Incognito Tab") != nil, "a private window is never captured")
    check(shots.appshotRefusal(bundleId: "dev.bridge.deck", windowTitle: "Bridge") == nil, "Bridge's own window can be captured")
    check(Appshot.readOwn(nil, config: shots).refused != nil, "with no Bridge window there is nothing to capture")

    func settled(_ axTitle: String, server: String, bundle: String = "com.google.Chrome") -> AppshotParams {
        var params = AppshotParams(bundleId: bundle, appName: "Chrome", windowTitle: axTitle, windowId: nil, text: nil, refused: nil)
        Appshot.settle(&params, picked: AppshotWindowInfo(number: 7, pid: 42, layer: 0, bounds: .zero, title: server), config: shots)
        return params
    }
    check(settled("", server: "New Incognito Tab").refused != nil && settled("", server: "New Incognito Tab").windowId == nil, "a private window with no Accessibility title is refused by its window-server name")
    check(settled("Docs", server: "Docs (Incognito)").refused != nil, "either title marks a private window")
    check(settled("Docs (Incognito)", server: "").refused != nil, "the Accessibility title alone does too")
    check(settled(" ", server: "Docs").windowTitle == "Docs" && settled(" ", server: "Docs").windowId == 7, "the window server names a window Accessibility cannot")
    check(settled("Docs", server: "Docs - Chrome").windowTitle == "Docs", "the Accessibility title comes first")

    check(shots.mayAskForText(bundleId: "com.tinyspeck.slackmacgap", everywhereActive: false), "Appshots alone may ask an Electron app for its text")
    check(shots.mayAskForText(bundleId: "com.microsoft.VSCode", everywhereActive: true), "also one that is off by default for suggestions")
    check(!shots.mayAskForText(bundleId: "com.1password.1password", everywhereActive: true), "never a password manager")
    var noShots = shots
    noShots.settings.appshots = false
    check(!noShots.mayAskForText(bundleId: "com.tinyspeck.slackmacgap", everywhereActive: false), "with both off, no app is asked")
    check(!noShots.mayAskForText(bundleId: "com.microsoft.VSCode", everywhereActive: true), "without Appshots an off app is not asked")
    check(shots.appshotRefusal(bundleId: "", windowTitle: "") != nil, "a window with no app is refused")
    check(shots.appshotRefusal(bundleId: "com.apple.Terminal", windowTitle: "zsh") == nil, "off-by-default apps can be captured: the press is deliberate")
    shots.settings.apps = [EverywhereAppRule(bundleId: "com.apple.mail", name: "Mail", access: "off")]
    check(shots.appshotRefusal(bundleId: "com.apple.mail", windowTitle: "Inbox") == nil, "an app set to off for suggestions can still be captured")
} catch {
    check(false, "policy fixture: \(error)")
}

// MARK: The wire to the host matches the protocol

func jsonObject(_ data: Data) -> NSObject? {
    (try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])) as? NSObject
}

do {
    let wire = try JSONSerialization.jsonObject(with: Data(contentsOf: fixtures.appendingPathComponent("everywhere-native-wire.json"))) as! [String: Any]
    let requests = wire["requests"] as! [String: [String: Any]]
    let encoder = JSONEncoder()
    func params(_ name: String) -> NSObject { requests[name]!["params"] as! NSObject }
    let mail = FieldSnapshot(bundleId: "com.apple.mail", appName: "Mail", windowTitle: "Re: October invoice", role: "AXTextArea", subrole: nil,
                             textBefore: "The October invoice total was", textAfter: "", selectedText: "",
                             visibleText: "Tom Becker (Acme) wrote:\nCould you confirm the October invoice total?", url: nil)
    var withUrl = mail
    withUrl.subrole = "AXSearchField"
    withUrl.url = "https://mail.example.com/thread/1"
    let encoded: [(String, Data)] = [
        ("complete", try encoder.encode(CompleteParams(mode: .continue, field: mail))),
        ("completeWithUrl", try encoder.encode(CompleteParams(mode: .rewrite, field: withUrl))),
        ("ask", try encoder.encode(AskParams(question: "What did I work on today?", includeFrontApp: true, frontApp: mail))),
        ("askAlone", try encoder.encode(AskParams(question: "What is PAY-19 about?", includeFrontApp: false, frontApp: nil))),
        ("activity", try encoder.encode(ActivityParams(events: [
            ActivityEvent(observedAt: "2026-12-05T12:00:00.000Z", bundleId: "com.apple.mail", appName: "Mail", windowTitle: "Inbox", text: "Tom Becker: October invoice"),
            ActivityEvent(observedAt: "2026-12-05T12:01:30.000Z", bundleId: "com.apple.Safari", appName: "Safari", windowTitle: "PAY-19", text: nil),
        ]))),
        ("assist", try encoder.encode(AssistParams(assistId: "a1", outcome: "partial", acceptedText: " $4,180.00,", finalText: "The October invoice total was $4,180.00,"))),
        ("assistDismissed", try encoder.encode(AssistParams(assistId: "a2", outcome: "dismissed", acceptedText: "", finalText: nil))),
        ("pause", try encoder.encode(PauseParams(paused: true))),
        ("appshot", try encoder.encode(AppshotParams(bundleId: "com.apple.Safari", appName: "Safari", windowTitle: "PAY-19 · Linear", windowId: 812,
                                                     text: "PAY-19 Invoice totals are off by one cent\nAssigned to Tom Becker", refused: nil))),
        ("appshotRefused", try encoder.encode(AppshotParams(bundleId: "com.1password.1password", appName: "1Password", windowTitle: "", windowId: nil,
                                                            text: nil, refused: "Bridge never captures a password manager."))),
    ]
    check(encoded.count == requests.count, "every request in the fixture is encoded here")
    for (name, data) in encoded {
        check(jsonObject(data) == params(name), "\(name) encodes exactly as the protocol expects: \(String(decoding: data, as: UTF8.self))")
    }
    let replies = wire["replies"] as! [String: Any]
    let complete = try JSONDecoder().decode(CompleteResult.self, from: JSONSerialization.data(withJSONObject: replies["complete"]!))
    check(complete.assistId == "a1" && complete.text == " $4,180.00, due December 15." && complete.sources.map(\.app) == ["Numbers"], "a completion reply decodes")
    let ask = try JSONDecoder().decode(AskResult.self, from: JSONSerialization.data(withJSONObject: replies["ask"]!))
    check(ask.sources.last?.link == "https://linear.app/acme/issue/PAY-19" && ask.sources.first?.link == nil, "an Ask reply keeps its links")
    check(ask.unrestrictedCalls?.map(\.tool) == ["search_issues", "update_issue"], "an Ask reply lists what Codex ran")
    check(EverywhereText.ranLine(ask.unrestrictedCalls ?? []) == "Codex ran Linear search_issues, Linear update_issue (failed)", "the panel names every call, and which failed")
    var older = replies["ask"] as! [String: Any]
    older.removeValue(forKey: "unrestrictedCalls")
    let olderAsk = try JSONDecoder().decode(AskResult.self, from: JSONSerialization.data(withJSONObject: older))
    check(olderAsk.unrestrictedCalls == nil && EverywhereText.ranLine(olderAsk.unrestrictedCalls ?? []).isEmpty, "an older host's reply decodes and shows no line")
} catch {
    check(false, "wire fixture: \(error)")
}

do {
    var sent: [Data] = []
    let link = HostLink { sent.append($0) }
    var got: Result<CompleteResult, HostError>?
    link.call("everywhere/everywhere_complete", PauseParams(paused: true)) { got = $0 }
    let envelope = jsonObject(sent[0]) as? [String: Any]
    check(envelope?["id"] as? Int == 1 && envelope?["method"] as? String == "everywhere/everywhere_complete" && (envelope?["params"] as? [String: Any])?["paused"] as? Bool == true, "a request is an envelope with an id, the method and its params")
    link.deliver(Data(#"{"id":99,"ok":true,"result":null}"#.utf8))
    check(got == nil && link.inFlight == 1, "a reply for another request is ignored")
    link.deliver(Data(#"{"id":1,"ok":true,"result":{"assistId":"a9","mode":"continue","text":" yes.","sources":[],"usedFallback":true}}"#.utf8))
    if case .success(let reply)? = got { check(reply.assistId == "a9" && reply.text == " yes.", "the matching reply decodes") } else { check(false, "the reply arrived") }
    check(link.inFlight == 0, "an answered request is done")

    var failure: Result<Nothing, HostError>?
    link.call("everywhere/everywhere_ask", PauseParams(paused: false)) { failure = $0 }
    link.deliver(Data(#"{"id":2,"ok":false,"error":"Everywhere is paused"}"#.utf8))
    check(failure.map { if case .failure(.host("Everywhere is paused")) = $0 { return true } else { return false } } == true, "a host error reaches the caller")

    var nothing: Result<Nothing, HostError>?
    link.call("everywhere/record_everywhere_assist", PauseParams(paused: false)) { nothing = $0 }
    link.deliver(Data(#"{"id":3,"ok":true,"result":null}"#.utf8))
    check(nothing.map { if case .success = $0 { return true } else { return false } } == true, "an empty result is a success")

    var dropped: Result<Nothing, HostError>?
    link.call("everywhere/everywhere_ask", PauseParams(paused: false)) { dropped = $0 }
    link.failAll("Everywhere stopped.")
    check(dropped.map { if case .failure(.host("Everywhere stopped.")) = $0 { return true } else { return false } } == true && link.inFlight == 0, "stopping answers everyone still waiting")
}

// MARK: Activity: deduplicated, never from apps it may not read, text only when it may be kept

do {
    let base = try JSONSerialization.jsonObject(with: Data(contentsOf: fixtures.appendingPathComponent("everywhere-policy.json"))) as! [String: Any]
    let config = EverywhereConfig(
        settings: try JSONDecoder().decode(EverywhereNativeSettings.self, from: JSONSerialization.data(withJSONObject: base["settings"]!)),
        policy: try JSONDecoder().decode(EverywherePolicy.self, from: JSONSerialization.data(withJSONObject: base["policy"]!)))
    var batches: [[ActivityEvent]] = []
    let tracker = ActivityTracker(config: { config }) { batches.append($0) }
    var reads = 0
    let text = { () -> String? in reads += 1; return "Tom Becker wrote: October invoice" }
    tracker.note(bundle: "com.apple.mail", appName: "Mail", title: "Inbox", config: config, text: text)
    tracker.note(bundle: "com.apple.mail", appName: "Mail", title: "Inbox", config: config, text: text)
    check(tracker.queue.count == 1, "the same app and window is noted once")
    check(tracker.queue.first?.text == "Tom Becker wrote: October invoice" && reads == 1, "text from an app set to remember is kept")
    tracker.note(bundle: "com.apple.Notes", appName: "Notes", title: "Q2 plan", config: config, text: text)
    check(tracker.queue.last?.windowTitle == "Q2 plan" && tracker.queue.last?.text == nil && reads == 1, "an app set to suggest gives its title and no text, and is not even read")
    tracker.note(bundle: "com.1password.1password", appName: "1Password", title: "Vault", config: config, text: text)
    tracker.note(bundle: "com.apple.Safari", appName: "Safari", title: "Bank — Private Browsing", config: config, text: text)
    tracker.note(bundle: "com.googlecode.iterm2", appName: "iTerm2", title: "zsh", config: config, text: text)
    check(tracker.queue.count == 2 && reads == 1, "password managers, private windows and apps that are off leave nothing, not even a title")
    tracker.flush()
    check(batches.count == 1 && batches[0].count == 2 && tracker.queue.isEmpty, "a flush sends what was queued")
    for index in 0..<ActivityTracker.batch {
        tracker.note(bundle: "com.apple.Notes", appName: "Notes", title: "Note \(index)", config: config, text: text)
    }
    check(batches.count == 2 && batches[1].count == ActivityTracker.batch, "a full batch goes without waiting")
    var titlesOnly = config
    titlesOnly.settings.captureLevel = "titles"
    tracker.note(bundle: "com.apple.mail", appName: "Mail", title: "Inbox again", config: titlesOnly, text: text)
    check(tracker.queue.last?.text == nil, "titles only keeps no text even from Mail")
}

// MARK: Easy to ignore: no notification API anywhere in Everywhere

do {
    let sources = scanned
    check(sources.count >= 10, "the source files to scan were passed")
    let banned = ["UserNotifications", "UNUserNotificationCenter", "NSUserNotification", "requestAuthorization", "dockTile", "badgeLabel", "NSSound"]
    for path in sources {
        let text = (try? String(contentsOfFile: path, encoding: .utf8)) ?? ""
        for word in banned {
            check(!text.contains(word), "\(URL(fileURLWithPath: path).lastPathComponent) uses \(word); Everywhere never notifies")
        }
    }
}

if failures > 0 {
    print("\(failures) Everywhere native check(s) failed")
    exit(1)
}
print("Everywhere native checks passed")
