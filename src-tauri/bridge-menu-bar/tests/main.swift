import AppKit
import Foundation
import SwiftUI
import UserNotifications

func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fatalError(message) }
}

let zero = Metric(value: 0, source: "reported", status: "current")
check(shortDay("2026-12-09") == "Dec 9" && shortDay("2026-01-31") == "Jan 31", "Recorded days read as short dates")
check(shortDay("2026-13-01") == "2026-13-01" && shortDay("today") == "today", "A day that is not a date is shown as it came")
check(UsageHeadline.title(cost: Metric(value: 1, source: "estimated", status: "current")) == "Estimated API cost · 30 days", "The headline label says the cost is an estimate")
check(UsageHeadline.title(cost: zero) == "API cost · 30 days" && UsageHeadline.title(cost: nil) == "Tokens · 30 days", "A measured or hidden cost is not called an estimate")
check(UsageHeadline.amount(Metric(value: 1_200_000, source: "estimated", status: "current")) == "$1.20", "The label carries the estimate, not a second sign")
check(UsageHeadline.amount(Metric(value: 1_200_000, source: "estimated", status: "stale")) == "$1.20 · stale", "A stale headline still says so")
check(UsageHeadline.amount(.unavailable) == "Unavailable" && UsageHeadline.count(.unavailable) == "Tokens unavailable", "Unknown usage never reads as zero")
check(countdown(172_900, now: Date(timeIntervalSince1970: 100)) == "2d" && countdown(176_500, now: Date(timeIntervalSince1970: 100)) == "2d 1h", "Whole days drop the empty hours")
check(quotaPercentLabel(0.36) == "0.36%" && quotaPercentLabel(99.64) == "99.64%", "Fractional Cursor usage must not look empty or exhausted")
check(quotaPercentLabel(0.001) == "<0.01%", "A small positive percentage must not become reported zero")
check(countLabel(zero) == "0", "Reported zero must remain zero")
check(countLabel(Metric(value: 27_933_293, source: "measured", status: "current")) == "27,933,293", "Large token counts must be readable")
check(compactCountLabel(Metric(value: 27_933_293, source: "measured", status: "current")) == "28M", "Summary token counts stay compact")
check(moneyLabel(zero) == "$0.00", "A reported zero cost is valid")
check(countLabel(.unavailable) == "Unavailable", "Unknown tokens must not become zero")
check(moneyLabel(.unavailable) == "Unavailable", "Unpriced usage must not become $0")
check(moneyLabel(Metric(value: 2_300_000, source: "estimated", status: "current")) == "≈ $2.30", "Estimated costs need a qualifier")
let compactPeriod = UsagePeriod(
    tokens: Metric(value: 18_400, source: "measured", status: "current"),
    costMicrousd: Metric(value: 1_240_000, source: "estimated", status: "current"),
    models: [])
check(usageSummaryValues(compactPeriod, showTokens: true, showCost: true) == "18K tokens · ≈ $1.24",
      "A summary combines labeled tokens and spend without repeated rows")
check(usageSummaryValues(compactPeriod, showTokens: true, showCost: false) == "18K tokens",
      "Token-only summaries retain their unit")
let stalePeriod = UsagePeriod(
    tokens: Metric(value: 18_400, source: "measured", status: "stale"),
    costMicrousd: .unavailable, models: [])
check(usageSummaryValues(stalePeriod, showTokens: true, showCost: false) == "18K tokens · stale",
      "Freshness follows the token unit in compact summaries")
let unavailablePeriod = UsagePeriod(tokens: .unavailable, costMicrousd: .unavailable, models: [])
check(usageSummaryValues(unavailablePeriod, showTokens: true, showCost: true) == "Tokens unavailable · Cost unavailable",
      "Unavailable summary values identify which metric is missing")
check(Metric(value: 42, source: "reported", status: "stale").current == nil, "Stale quota cannot drive a current percentage")
check(countdown(3_700, now: Date(timeIntervalSince1970: 100)) == "1h 0m", "Reset countdown uses seconds")
check(moneyLabel(Metric(value: 0, source: "reported", status: "stale")) == "$0.00 · stale", "Historical costs retain freshness")

// Rust round-trips this same fixture against its generated wire contract.
let fixture = try JSONDecoder().decode(Presentation.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
check(fixture.settings.schemaVersion == 1 && fixture.settings.displayMode == "remaining", "Settings wire names must agree")
check(fixture.selectedUsage?.windows[0].usedPercent.current == 0, "Reported zero survives Rust to Swift")
check(fixture.selectedUsage?.windows[1].usedPercent.current == nil, "Stale usage stays historical")
check(moneyLabel(fixture.selectedUsage!.today.costMicrousd) == "≈ $1.20", "Estimated cost survives Rust to Swift")
check(moneyLabel(fixture.selectedUsage!.month.costMicrousd) == "Unavailable", "Unpriced totals stay unavailable")
check(fixture.selectedUsage?.today.models[0].totalTokens.current == 60, "Model token fields must agree")
// Unread chats ride the same snapshot. A host that predates them sends none.
check(fixture.attention == AttentionCounts(total: 4, needsYou: 1), "Unread counts survive Rust to Swift")
var withoutAttention = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: Any]
withoutAttention.removeValue(forKey: "attention")
let legacy = try JSONDecoder().decode(Presentation.self, from: JSONSerialization.data(withJSONObject: withoutAttention))
check(legacy.attention == nil && attentionLabel(legacy.attention) == nil, "A snapshot without unread counts shows nothing unread")
check(attentionLabel(total: 0, needsYou: 0) == nil, "Nothing unread hides the row")
check(attentionLabel(total: 1, needsYou: 1) == "1 chat needs you", "One request reads singular")
check(attentionLabel(total: 2, needsYou: 2) == "2 chats need you", "Requests read plural")
check(attentionLabel(total: 1, needsYou: 0) == "1 unread chat", "One finished chat reads singular")
check(attentionLabel(total: 3, needsYou: 0) == "3 unread chats", "Finished chats read plural")
check(attentionLabel(total: 4, needsYou: 1) == "1 chat needs you · 3 unread", "Requests come first, the rest are counted after")
check(accessibleTitle("Bridge usage menu", attention: nil) == "Bridge usage menu", "Nothing is appended when nothing is unread")
check(accessibleTitle("Bridge usage menu", attention: AttentionCounts(total: 0, needsYou: 0)) == "Bridge usage menu", "Zero appends nothing")
check(accessibleTitle("Bridge usage menu", attention: AttentionCounts(total: 2, needsYou: 2)) == "Bridge usage menu, 2 chats need you",
      "VoiceOver and the tooltip end with what is unread")
let plainIcon = MenuController.templateIcon()
let dottedIcon = iconWithUnreadDot(plainIcon)
check(dottedIcon.isTemplate && dottedIcon.size == plainIcon.size, "The dotted icon stays a template of the same size")
check(dottedIcon.tiffRepresentation != plainIcon.tiffRepresentation, "The dot is drawn")
let colored = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { rect in NSColor.systemBlue.setFill(); rect.fill(); return true }
check(!iconWithUnreadDot(colored).isTemplate, "A colored provider icon keeps its colors")

// Notification banners: what each request becomes, and what a click says.
let categories = Dictionary(uniqueKeysWithValues: notificationCategories().map { ($0.identifier, $0) })
check(categories["bridge.approval"]?.actions.map(\.identifier) == ["allow-once", "decline", "open"], "An approval offers Allow once, Decline and Open")
check(categories["bridge.approval"]?.actions[0].options.contains(.authenticationRequired) == true, "Allowing from a locked Mac needs it unlocked")
check(categories["bridge.approval"]?.actions[1].options.contains(.destructive) == true, "Decline reads as destructive")
check(categories["bridge.approval"]?.actions[2].options.contains(.foreground) == true, "Open brings Bridge forward")
check(categories["bridge.chat"]?.actions.map(\.identifier) == ["open"], "A chat banner offers Open only")
let approvalRequest = notificationRequest(Data(#"{"title":"Bridge needs you","body":"Run tests?","sessionId":"s1","approvalEventId":42}"#.utf8))!
check(approvalRequest.content.categoryIdentifier == "bridge.approval", "A request with an approval id gets the approval actions")
check(approvalRequest.identifier == "bridge.chat.s1", "One banner per chat: a newer one replaces the older")
check(approvalRequest.content.userInfo["sessionId"] as? String == "s1" && (approvalRequest.content.userInfo["approvalEventId"] as? NSNumber)?.int64Value == 42, "The ids ride in userInfo")
check(approvalRequest.content.sound == nil, "No banner sound: Bridge plays its own")
let chatRequest = notificationRequest(Data(#"{"title":"Turn completed","body":"Fix login","sessionId":"s2","approvalEventId":null}"#.utf8))!
check(chatRequest.content.categoryIdentifier == "bridge.chat" && chatRequest.content.userInfo["approvalEventId"] == nil, "A chat without an approval gets Open only")
let bareRequest = notificationRequest(Data(#"{"title":"Handled already","body":"Answered elsewhere."}"#.utf8))!
check(bareRequest.content.categoryIdentifier.isEmpty && !bareRequest.identifier.hasPrefix("bridge.chat."), "No chat, no actions")
check(notificationRequest(Data("{}".utf8)) == nil && notificationRequest(Data(#"{"title":"","body":"x"}"#.utf8)) == nil, "Not a request, no banner")
let clickInfo: [AnyHashable: Any] = ["sessionId": "s1", "approvalEventId": NSNumber(value: 42)]
check(notificationClickJSON(UNNotificationDefaultActionIdentifier, clickInfo) == #"{"action":"default","approvalEventId":42,"sessionId":"s1"}"#, "A body click is the default action")
check(notificationClickJSON("allow-once", clickInfo) == #"{"action":"allow-once","approvalEventId":42,"sessionId":"s1"}"#, "Allow once carries the ids")
check(notificationClickJSON("open", ["sessionId": "s2"]) == #"{"action":"open","sessionId":"s2"}"#, "Open without an approval id")
check(notificationClickJSON(UNNotificationDismissActionIdentifier, clickInfo) == nil, "Dismissing says nothing")
check(!notificationsAvailable(), "A test binary is not an app bundle")
check(notificationStatusName(.notDetermined, .none) == "notAsked", "Never asked is its own state, so Settings can offer to ask")
check(notificationStatusName(.denied, .banner) == "off", "Denied is off")
check(notificationStatusName(.authorized, .banner) == "allowed" && notificationStatusName(.authorized, .alert) == "allowed", "Banners and alerts both show")
check(notificationStatusName(.authorized, .none) == "off", "Allowed with the style set to None still shows nothing")
check(notificationStatusName(.provisional, .banner) == "allowed", "Provisional delivery still delivers")
check(!notificationStatus(true, { _ in }), "No status before the center is installed")

// The dev helper's lines (NotifierProtocol.swift), as src-tauri/src/notifications.rs writes and reads them.
let posted = notifierCommand(Data(#"{"type":"post","request":{"title":"Bridge needs you","body":"Run tests?","sessionId":"s1","approvalEventId":42}}"#.utf8))
if case .post(let data)? = posted, let request = notificationRequest(data) {
    check(request.content.title == "Bridge needs you" && request.content.categoryIdentifier == BridgeNotification.approvalCategory,
          "A posted line becomes the same banner the app posts in process")
} else {
    check(false, "A post line carries its request")
}
check(notifierCommand(Data(#"{"type":"status","ask":true}"#.utf8)) == .status(ask: true), "A status line can ask")
check(notifierCommand(Data(#"{"type":"status"}"#.utf8)) == .status(ask: false), "A status line without ask only reports")
check(notifierCommand(Data(#"{"type":"post"}"#.utf8)) == nil && notifierCommand(Data("nope".utf8)) == nil && notifierCommand(Data(#"{"type":"quit"}"#.utf8)) == nil,
      "Anything else is ignored")
check(notifierClickLine(#"{"action":"allow-once","approvalEventId":42,"sessionId":"s1"}"#) == #"{"click":{"action":"allow-once","approvalEventId":42,"sessionId":"s1"},"type":"click"}"#,
      "A click goes back wrapped, ids intact")
check(notifierClickLine("not json") == nil, "A broken click is dropped")
check(notifierLine(["type": "hello", "token": "t-1"]) == #"{"token":"t-1","type":"hello"}"#, "The hello carries the launch token")

var available = fixture.selectedUsage!
available.windows[1].usedPercent = Metric(value: 58, source: "reported", status: "current")
check(available.menuWindow("auto", now: 100)?.id == "weekly", "Automatic headlines the window closest to exhaustion, not the first slot")
available.windows[0].usedPercent = Metric(value: 71, source: "reported", status: "current")
check(available.menuWindow("auto", now: 100)?.id == "session", "Automatic follows the tightest window as usage moves")
available.windows[0].usedPercent = .unavailable
check(available.menuWindow("auto", now: 100)?.id == "weekly", "Automatic supports weekly-only accounts")
check(available.menuWindow("session", now: 100)?.usedPercent.current == nil, "Explicit selection must not silently switch windows")

var switched = fixture
switched.settings.cursorEnabled = true
switched.settings.selectedProvider = "cursor"
check(switched.selectedUsage?.provider == "cursor" && switched.statusUsage?.provider == "codex", "Detail selection must not change the first favorite's status usage")
check(switched.selectedUsage?.menuWindow("auto", now: 100)?.usedPercent.current == 0.36, "Cursor percentages must not be multiplied by 100")
check(moneyLabel(switched.selectedUsage!.accountMetrics![0].value) == "$1.00", "Account money shares micro-USD units")
switched.settings.cursorEnabled = false
check(switched.settings.activeProvider == "cursor" && switched.selectedUsage == nil,
      "A pinned disconnected selection stays visible without exposing cached usage")
switched.settings.codexEnabled = false
check(switched.selectedUsage == nil, "All providers disabled hides cached usage")
switched.settings.claudeEnabled = true
switched.settings.selectedProvider = "claude"
check(switched.selectedUsage?.provider == "claude", "Claude can be the only enabled provider")
switched.settings.claudeEnabled = false
switched.settings.opencodeEnabled = true
switched.settings.pinnedProviders = ["opencode"]
switched.settings.selectedProvider = "opencode"
check(switched.selectedUsage?.provider == "opencode", "OpenCode can be the only enabled provider")

// The spoken status must describe the same provider/value as the visible text,
// including real zero, missing quota, stale observations and estimated prices.
var statusPresentation = fixture
statusPresentation.usage!.providers[0].observedAt = 100
statusPresentation.usage!.providers[0].windows[0].resetsAt = 3_700
statusPresentation.settings.quotaWindow = "session"
var status = MenuStatus(statusPresentation, now: 100)
check(status.title == "100%" && status.accessibilityTitle.contains("Codex, 5-hour, 100% remaining"),
      "Zero used must be announced as all quota remaining")
statusPresentation.settings.displayMode = "used"
status = MenuStatus(statusPresentation, now: 100)
check(status.title == "0%" && status.accessibilityTitle.contains("0% used"), "Used mode must speak the visible percentage")
status = MenuStatus(statusPresentation, now: 700)
check(status.title == "—" && status.accessibilityTitle.contains("stale"), "Old quota must not be spoken as current")
statusPresentation.usage!.providers[0].windows[0].usedPercent = .unavailable
status = MenuStatus(statusPresentation, now: 100)
check(status.title == "—" && status.accessibilityTitle.contains("unavailable"), "Missing quota must not be spoken as zero or stale")
statusPresentation.settings.displayMode = "cost"
status = MenuStatus(statusPresentation, now: 100)
check(status.title == "≈ $1.20" && status.accessibilityTitle.contains("estimated cost $1.20"), "VoiceOver must explain estimated prices")
statusPresentation.usage!.providers[0].error = "Account session expired"
statusPresentation.usage!.providers[0].observedAt = nil
status = MenuStatus(statusPresentation, now: 100)
check(status.title == "≈ $1.20" && !status.accessibilityTitle.contains("stale"), "An account auth failure must not taint freshly computed local cost")
statusPresentation.usage!.providers[0].today.costMicrousd.status = "stale"
status = MenuStatus(statusPresentation, now: 100)
check(status.title == "≈ $1.20 · stale" && status.accessibilityTitle.contains("estimated cost $1.20 · stale"), "Metric-level stale cost must retain both qualifiers")
statusPresentation.usage!.providers[0].today.costMicrousd = .unavailable
status = MenuStatus(statusPresentation, now: 100)
check(status.title == "—" && status.accessibilityTitle.contains("cost unavailable"), "Unknown prices must not be spoken as free")
statusPresentation.settings.cursorEnabled = true
statusPresentation.settings.selectedProvider = "cursor"
statusPresentation.settings.displayMode = "icon"
check(MenuStatus(statusPresentation, now: 100).accessibilityTitle == "Bridge usage menu, Codex", "Icon-only status must identify the first favorite independently of the selected tab")
statusPresentation.settings.codexEnabled = false
statusPresentation.settings.cursorEnabled = false
check(MenuStatus(statusPresentation, now: 100).title == "" && MenuStatus(statusPresentation, now: 100).accessibilityTitle.contains("disconnected"),
      "A disabled pinned provider must not leave old status data or connectivity text")

// Every status renderer uses the first favorite, even while another tab is open.
var pinnedStatus = fixture
pinnedStatus.settings.cursorEnabled = true
pinnedStatus.settings.displayMode = "used"
pinnedStatus.settings.statusLayout = [["provider", "space", "used", "space", "todayCost"]]
pinnedStatus.usage!.providers[0].observedAt = 100
pinnedStatus.usage!.providers[0].windows[0].resetsAt = 3_700
let originalStatus = MenuStatus(pinnedStatus, now: 100)
let originalLayout = StatusLayout(pinnedStatus, now: 100).visibleText
pinnedStatus.settings.selectedProvider = "cursor"
check(pinnedStatus.selectedUsage?.provider == "cursor" && pinnedStatus.statusUsage?.provider == "codex",
      "The detail card can change without changing status data ownership")
check(MenuStatus(pinnedStatus, now: 100).title == originalStatus.title
      && MenuStatus(pinnedStatus, now: 100).accessibilityTitle == originalStatus.accessibilityTitle
      && StatusLayout(pinnedStatus, now: 100).visibleText == originalLayout,
      "Plain text, accessibility and custom status layouts remain pinned across tab switches")
pinnedStatus.settings.pinnedProviders = ["cursor", "codex"]
check(pinnedStatus.statusUsage?.provider == "cursor" && StatusLayout(pinnedStatus, now: 100).text("provider").0 == "Cursor",
      "Changing the first favorite updates status ownership")
pinnedStatus.settings.cursorEnabled = false
check(pinnedStatus.statusUsage == nil && MenuStatus(pinnedStatus, now: 100).accessibilityTitle.contains("Cursor, disconnected"),
      "A disconnected first favorite never substitutes another enabled account")
pinnedStatus.settings.pinnedProviders = []
check(pinnedStatus.settings.statusProvider == "codex", "Without favorites, the first enabled provider owns status")
pinnedStatus.settings.codexEnabled = false
check(pinnedStatus.settings.statusProvider == nil && MenuStatus(pinnedStatus, now: 100).title.isEmpty,
      "Without favorites or enabled providers, no quota is displayed")

var meterStatus = fixture
meterStatus.settings.cursorEnabled = true
let meterNow = Int64(Date().timeIntervalSince1970)
for providerIndex in meterStatus.usage!.providers.indices {
    meterStatus.usage!.providers[providerIndex].observedAt = meterNow
    for windowIndex in meterStatus.usage!.providers[providerIndex].windows.indices {
        meterStatus.usage!.providers[providerIndex].windows[windowIndex].resetsAt = meterNow + 3_600
        meterStatus.usage!.providers[providerIndex].windows[windowIndex].usedPercent = Metric(value: providerIndex == 0 ? 20 : 80, source: "reported", status: "current")
    }
}
let pinnedMeter = MenuController.meterIcon(meterStatus).tiffRepresentation!
meterStatus.settings.selectedProvider = "cursor"
check(MenuController.meterIcon(meterStatus).tiffRepresentation! == pinnedMeter,
      "Template meter pixels stay pinned when the detail tab changes")
meterStatus.settings.pinnedProviders = ["cursor", "codex"]
check(MenuController.meterIcon(meterStatus).tiffRepresentation! != pinnedMeter,
      "Template meter pixels update when the first favorite changes")

// A short loading card must expand with its data while the same menu row stays
// attached. Clamp real scroll origins when content shrinks or the screen changes.
final class MeasuredMenuDocument: NSView {
    var measuredHeight: CGFloat = 80
    var usesFlippedCoordinates = true
    override var isFlipped: Bool { usesFlippedCoordinates }
    override var fittingSize: NSSize { NSSize(width: 350, height: measuredHeight) }
}
let document = MeasuredMenuDocument(frame: .zero)
let scroll = MenuCardScrollView(document: document, width: 350, maximumHeight: 300)
check(scroll.frame.height == 80 && scroll.intrinsicContentSize.height == 80 && !scroll.hasVerticalScroller,
      "Short content must not reserve a scroll gutter or oversized native row")
document.measuredHeight = 720
scroll.updateSize(maximumHeight: 300)
check(scroll.frame.height == 300 && scroll.fittingSize.height == 300 && document.frame.height == 720 && !scroll.hasVerticalScroller,
      "A loaded card must expand inside its bounded viewport without showing a scrollbar")
scroll.contentView.scroll(to: NSPoint(x: 0, y: 420))
check(scroll.contentView.bounds.maxY == document.frame.maxY, "Hidden scroll indicators must not prevent reaching the final row")
scroll.contentView.scroll(to: NSPoint(x: 0, y: 150))
document.measuredHeight = 900
scroll.updateSize(maximumHeight: 300)
check(scroll.contentView.bounds.minY == 150, "Same-provider updates must preserve the reader's offset")
document.measuredHeight = 350
scroll.updateSize(maximumHeight: 300)
check(scroll.contentView.bounds.minY == 50, "Shrinking content must clamp a previous deep scroll position")
document.measuredHeight = 100
scroll.updateSize(maximumHeight: 300)
check(scroll.frame.height == 100 && scroll.contentView.bounds.minY == 0 && !scroll.hasVerticalScroller,
      "A tall-to-short update must shrink the native row and clear scrolling")
document.measuredHeight = 720
scroll.updateSize(maximumHeight: 160)
scroll.contentView.scroll(to: NSPoint(x: 0, y: 200))
scroll.updateSize(maximumHeight: 120, resetScroll: true)
check(scroll.frame.height == 120 && scroll.contentView.bounds.minY == 0, "A new provider must start at the top within the current screen cap")
let unflipped = MeasuredMenuDocument(frame: .zero)
unflipped.usesFlippedCoordinates = false
unflipped.measuredHeight = 720
let unflippedScroll = MenuCardScrollView(document: unflipped, width: 350, maximumHeight: 300)
check(unflippedScroll.contentView.bounds.minY == 420, "Unflipped documents must also start at the visual top")
unflippedScroll.contentView.scroll(to: NSPoint(x: 0, y: 270))
unflipped.measuredHeight = 900
unflippedScroll.updateSize(maximumHeight: 300)
check(unflippedScroll.contentView.bounds.minY == 450, "Unflipped documents must preserve distance from the visual top")

// Exercise the production SwiftUI document too: a same-width observed update
// must be measured in this delivery, not after closing and reopening the menu.
let hostedState = MenuState()
hostedState.showingOverview = false
let hostedDocument = NSHostingView(rootView: MenuCard(state: hostedState))
let hostedScroll = MenuCardScrollView(document: hostedDocument, width: 350, maximumHeight: 1_000)
let loadingHeight = hostedScroll.frame.height
hostedState.presentation = fixture
hostedScroll.updateSize(maximumHeight: 1_000)
check(hostedScroll.frame.height > loadingHeight + 100, "Loading-to-data must resize the real hosted SwiftUI card immediately")
hostedState.presentation = Presentation(settings: .initial, usage: nil, refreshing: true, error: nil)
hostedScroll.updateSize(maximumHeight: 1_000)
check(hostedScroll.frame.height < loadingHeight + 50, "Removing provider data must shrink the real hosted SwiftUI card immediately")
var trackedCardMeasured = false
MenuRunLoop.schedule {
    hostedState.presentation = fixture
    hostedScroll.updateSize(maximumHeight: 1_000)
    trackedCardMeasured = hostedScroll.frame.height > loadingHeight + 100
}
CFRunLoopRunInMode(CFRunLoopMode(RunLoop.Mode.eventTracking.rawValue as CFString), 0.1, true)
check(trackedCardMeasured, "The same snapshot delivery must resize real SwiftUI content in menu tracking mode")

// History interaction belongs to the provider surface and survives replacement
// snapshots and hosted-card reconstruction without affecting another provider.
hostedState.setHistoryMetric("cost", for: "codex")
hostedState.setHistoryDay("2026-09-08", for: "codex")
hostedState.presentation = fixture
check(hostedState.historySelection(for: "codex") == MenuState.HistorySelection(day: "2026-09-08", metric: "cost"),
      "A provider history selection must survive a new snapshot")
check(hostedState.historySelection(for: "cursor") == MenuState.HistorySelection(),
      "History selection must not leak across providers")
let reconstructedHistoryCard = NSHostingView(rootView: MenuCard(state: hostedState))
reconstructedHistoryCard.layoutSubtreeIfNeeded()
check(hostedState.historySelection(for: "codex").metric == "cost",
      "Rebuilding the hosted card must preserve its provider-local metric")
let missingHistoryDay = DailyUsageView(usage: fixture.usage!.providers[0], showCost: true, showTokens: true,
    selectedDay: .constant("1900-01-01"), chartMetric: "tokens")
check(missingHistoryDay.selected == nil, "An expired day selection must never substitute the whole month's totals")

let coalescedDocument = MeasuredMenuDocument(frame: .zero)
let coalescedScroll = MenuCardScrollView(document: coalescedDocument, width: 350, maximumHeight: 300)
coalescedDocument.measuredHeight = 500
coalescedScroll.scheduleUpdateSize(maximumHeight: 260)
coalescedScroll.scheduleUpdateSize(maximumHeight: 180, resetScroll: true)
check(coalescedScroll.frame.height == 80, "A scheduled resize must not reenter the current SwiftUI update")
CFRunLoopRunInMode(CFRunLoopMode(RunLoop.Mode.eventTracking.rawValue as CFString), 0.1, true)
check(coalescedScroll.frame.height == 180 && !coalescedScroll.hasVerticalScroller,
      "Coalesced menu-tracking resize applies the latest bound once")

let appearanceRoot = NSMenu()
let appearanceChild = NSMenu()
let appearanceItem = NSMenuItem(title: "Details", action: nil, keyEquivalent: "")
appearanceItem.submenu = appearanceChild
appearanceRoot.addItem(appearanceItem)
for name in [NSAppearance.Name.aqua, .darkAqua, .accessibilityHighContrastAqua, .accessibilityHighContrastDarkAqua] {
    let appearance = NSAppearance(named: name)!
    MenuAppearance.pin(appearanceRoot, to: appearance)
    check(appearanceRoot.appearance === appearance && appearanceChild.appearance === appearance,
          "Root and child menus must preserve the exact appearance, including accessibility attributes")
}

// A provider snapshot arriving while the breakdown is open must preserve the
// tracked menu and its model children. Exercise native menu objects without
// creating a status item, displaying a menu, or reading a live provider.
var breakdownPresentation = fixture
breakdownPresentation.settings.cursorEnabled = true
breakdownPresentation.settings.opencodeEnabled = true
breakdownPresentation.settings.pinnedProviders = ["codex", "claude", "cursor", "opencode"]
for index in breakdownPresentation.usage!.providers.indices {
    let provider = breakdownPresentation.usage!.providers[index].provider
    breakdownPresentation.usage!.providers[index].today.models[0].model = "\(provider)-model"
}
let breakdownState = MenuState()
breakdownState.showingOverview = false
breakdownState.presentation = breakdownPresentation
let breakdown = ModelBreakdownMenu(state: breakdownState)
let parentMenu = NSMenu()
parentMenu.addItem(breakdown.item)
let trackedMenu = breakdown.menu
let trackedModel = trackedMenu.items[1]
let trackedValues = trackedModel.submenu!
check(trackedModel.title == "codex-model", "The breakdown initially uses the selected provider")
breakdown.menuWillOpen(trackedMenu)
breakdownState.presentation.settings.selectedProvider = "cursor"
breakdown.update()
check(breakdown.item.submenu === trackedMenu && trackedMenu.items[1] === trackedModel,
      "A provider switch must preserve the tracked breakdown and its model rows")
check(trackedModel.submenu === trackedValues && trackedModel.title == "codex-model",
      "The currently open model submenu must remain intact")
breakdownState.presentation.settings.selectedProvider = "opencode"
breakdownState.presentation.settings.showCost = false
breakdown.update()
breakdown.menuDidClose(trackedMenu)
check(trackedMenu.items[1] === trackedModel, "The close callback must not mutate menu structure")
breakdown.menuNeedsUpdate(trackedMenu)
check(parentMenu.items[0] === breakdown.item && breakdown.item.submenu === trackedMenu,
      "Refreshing the child must preserve the parent menu's structure")
check(trackedMenu.items[1].title == "opencode-model", "Reopening must read the latest provider, skipping superseded snapshots")
check(trackedMenu.items[1].submenu!.items.count == 4, "Reopening must apply the latest cost visibility preference")

// An open NSMenu must receive Rust snapshots without waiting for dismissal.
// The fallback block must not run the operation twice or release its context twice.
var deliveries = 0
MenuRunLoop.schedule { deliveries += 1 }
CFRunLoopRunInMode(CFRunLoopMode(RunLoop.Mode.eventTracking.rawValue as CFString), 0.1, true)
check(deliveries == 1, "Snapshot delivery must run in the menu tracking loop")
CFRunLoopRunInMode(.defaultMode, 0.1, true)
check(deliveries == 1, "The default-mode fallback must not repeat a tracking delivery")
MenuRunLoop.schedule { deliveries += 1 }
CFRunLoopRunInMode(.defaultMode, 0.1, true)
check(deliveries == 2, "A closed menu must still receive snapshots")
CFRunLoopRunInMode(CFRunLoopMode(RunLoop.Mode.eventTracking.rawValue as CFString), 0.1, true)
check(deliveries == 2, "Opening a menu later must not replay an old snapshot")

let callbackCount = UnsafeMutablePointer<Int>.allocate(capacity: 1)
callbackCount.initialize(to: 0)
let queued = DispatchSemaphore(value: 0)
Thread {
    scheduleMenuBarTask({ context in
        check(Thread.isMainThread, "The worker callback must execute on AppKit's main thread")
        context.assumingMemoryBound(to: Int.self).pointee += 1
    }, UnsafeMutableRawPointer(callbackCount))
    queued.signal()
}.start()
check(queued.wait(timeout: .now() + 2) == .success, "A worker must enqueue without waiting for the main thread")
CFRunLoopRunInMode(CFRunLoopMode(RunLoop.Mode.eventTracking.rawValue as CFString), 0.1, true)
CFRunLoopRunInMode(.defaultMode, 0.1, true)
check(callbackCount.pointee == 1, "The C ABI context must be delivered once from a worker")
callbackCount.deinitialize(count: 1)
callbackCount.deallocate()

// Used-first bars are independent of status-item text and must distinguish
// exhausted quota, real zero, missing observations, and stale provider data.
var quotaUsage = fixture.selectedUsage!
quotaUsage.observedAt = 100
quotaUsage.error = nil
var quotaWindow = quotaUsage.windows[0]
quotaWindow.resetsAt = 9_100
quotaWindow.windowMinutes = 300
quotaWindow.usedPercent = Metric(value: 100, source: "reported", status: "current")
var quotaDisplay = QuotaDisplay(quotaWindow, usage: quotaUsage, mode: "used", now: Date(timeIntervalSince1970: 100), failed: false)
check(quotaDisplay.fill == 1 && quotaDisplay.valueLabel == "100% used" && quotaDisplay.counterpart == "0% left", "Exhausted quota must fill the entire used bar")
quotaDisplay = QuotaDisplay(quotaWindow, usage: quotaUsage, mode: "remaining", now: Date(timeIntervalSince1970: 100), failed: false)
check(quotaDisplay.fill == 0 && quotaDisplay.valueLabel == "0% left", "Remaining mode deliberately empties an exhausted bar")
quotaWindow.usedPercent = zero
quotaDisplay = QuotaDisplay(quotaWindow, usage: quotaUsage, mode: "used", now: Date(timeIntervalSince1970: 100), failed: false)
check(quotaDisplay.fill == 0 && quotaDisplay.counterpart == "100% left", "Reported zero stays an observed empty used bar")
quotaWindow.usedPercent = .unavailable
check(QuotaDisplay(quotaWindow, usage: quotaUsage, mode: "used", now: Date(timeIntervalSince1970: 100), failed: false).fill == nil, "Unavailable must not masquerade as zero")
quotaWindow.usedPercent = Metric(value: 42, source: "reported", status: "current")
check(QuotaDisplay(quotaWindow, usage: quotaUsage, mode: "used", now: Date(timeIntervalSince1970: 800), failed: false).valueLabel == "Stale", "Old values stay stale independently of bar direction")
quotaUsage.error = "Account unavailable"
check(QuotaDisplay(quotaWindow, usage: quotaUsage, mode: "used", now: Date(timeIntervalSince1970: 100), failed: false).fill == nil, "Provider errors must suppress current-looking quota")
check(quotaPace(quotaWindow, used: 25, now: Date(timeIntervalSince1970: 100)) == "25% in reserve", "Reserve is elapsed-time allowance less usage, not credits")
check(quotaPace(quotaWindow, used: 75, now: Date(timeIntervalSince1970: 100)) == "25% in deficit", "Ahead-of-time consumption is a pace deficit")
check(quotaPace(quotaWindow, used: nil, now: Date(timeIntervalSince1970: 100)) == nil, "Unknown or stale values must have no forecast")
check(quotaPace(quotaWindow, used: 100, now: Date(timeIntervalSince1970: 100)) == nil, "An exhausted quota must not suggest reserve")

var layoutPresentation = fixture
layoutPresentation.usage!.providers[0].observedAt = 100
layoutPresentation.usage!.providers[0].windows[0] = quotaWindow
layoutPresentation.usage!.providers[0].windows[1].usedPercent = Metric(value: 74, source: "reported", status: "current")
layoutPresentation.usage!.providers[0].windows[1].resetsAt = 172_800
layoutPresentation.settings.statusLayout = [["icon", "space", "fiveHourUsed"], ["weeklyRemaining"]]
var statusLayout = StatusLayout(layoutPresentation, now: 100)
check(statusLayout.visibleText == "\u{fffc} 5h 42%\n7d 26%", "Two-line layouts preserve order and spaces")
check(statusLayout.accessibilityTitle.contains("42% used") && statusLayout.accessibilityTitle.contains("26% remaining"), "Custom visible percentages must retain spoken semantics")
check(statusLayout.attributedTitle(icon: MenuController.templateIcon()).attribute(.attachment, at: 0, effectiveRange: nil) != nil, "The icon token must render an actual template attachment")
statusLayout = StatusLayout(layoutPresentation, now: 900)
check(statusLayout.visibleText.contains("5h —") && statusLayout.accessibilityTitle.contains("stale"), "Custom layouts must not present stale quota as current")
layoutPresentation.settings.statusLayout = [["todayCost"]]
layoutPresentation.usage!.providers[0].error = "Expired account"
check(StatusLayout(layoutPresentation, now: 100).visibleText == "≈ $1.20", "Account failures must not invalidate local ledger cost in a layout")
layoutPresentation.settings.statusLayout = [["space", "dot"]]
check(!StatusLayout(layoutPresentation, now: 100).hasContent, "A whitespace-only layout must fall back to a visible status item")

let overviewState = MenuState()
overviewState.presentation = fixture
let overviewBreakdown = ModelBreakdownMenu(state: overviewState)
check(overviewBreakdown.item.isHidden, "Overview must omit cost/model breakdown actions")
overviewState.showingOverview = false
overviewBreakdown.update()
check(!overviewBreakdown.item.isHidden, "Provider details retain the model breakdown")
let visibleBeforeTracking = overviewBreakdown.item.isHidden
let childBeforeTracking = overviewBreakdown.menu.items[1]
overviewBreakdown.parentTracking = true
overviewState.showingOverview = true
overviewBreakdown.update()
check(overviewBreakdown.item.isHidden == visibleBeforeTracking && !overviewBreakdown.item.isEnabled, "Switching to Overview must not remove a root row during tracking")
check(overviewBreakdown.menu.items[1] === childBeforeTracking, "Root tracking must also defer submenu reconstruction")
overviewBreakdown.parentTracking = false
overviewBreakdown.update()
check(overviewBreakdown.item.isHidden, "The next closed-menu update can remove the unused breakdown row")
layoutPresentation.settings.statusLayout = [["icon", "space", "used"]]
let leadingLayout = StatusLayout(layoutPresentation, now: 100)
check(leadingLayout.hasLeadingIcon && !leadingLayout.requiresTemplateImage, "Single-line leading icons stay in AppKit's native image slot")
check(leadingLayout.attributedTitle(icon: MenuController.templateIcon(), omitLeadingIcon: true).attribute(.attachment, at: 0, effectiveRange: nil) == nil, "A leading icon must not be duplicated as a text attachment")
layoutPresentation.settings.statusLayout = [["icon", "space", "fiveHourUsed"], ["weeklyUsed"]]
let stackedImage = StatusLayout(layoutPresentation, now: 100).templateImage(icon: MenuController.templateIcon())
check(stackedImage.isTemplate && stackedImage.size.height <= 22, "Stacked text and inline icons must tint as one status-bar-sized alpha mask")
let meterImage = MenuController.meterIcon(layoutPresentation)
check(meterImage.isTemplate && meterImage.size == NSSize(width: 18, height: 18), "Quota icon customization must preserve the template contract")

let image = MenuController.templateIcon()
check(image.isTemplate, "Menu icon must be a system template")
check(image.size == NSSize(width: 18, height: 18), "Menu icon uses point dimensions")
let refreshMenuIcon = MenuController.menuSymbol("arrow.clockwise")
let intervalMenuIcon = MenuController.menuSymbol("clock")
check(refreshMenuIcon?.isTemplate == true && refreshMenuIcon?.size == NSSize(width: 16, height: 16),
      "Refresh uses a standard 16pt template icon")
check(intervalMenuIcon?.isTemplate == true && intervalMenuIcon?.size == NSSize(width: 16, height: 16),
      "Refresh interval uses a standard 16pt template icon")
let bridgeMenuIcon = MenuController.menuBridgeIcon()
check(bridgeMenuIcon.isTemplate && bridgeMenuIcon.size == NSSize(width: 16, height: 16),
      "Open Bridge uses the transparent Bridge template mark at menu size")
let representation = NSBitmapImageRep(data: image.tiffRepresentation!)!
var clear = 0
var ink = 0
for y in 0..<representation.pixelsHigh {
    for x in 0..<representation.pixelsWide {
        let color = representation.colorAt(x: x, y: y)!.usingColorSpace(.deviceRGB)!
        if color.alphaComponent == 0 { clear += 1 }
        else {
            ink += 1
            check(color.redComponent == color.greenComponent && color.greenComponent == color.blueComponent, "Template must have no colored pixels")
        }
    }
}
check(clear > 0 && ink > 0, "Icon must contain an alpha mask and visible ink")
check(representation.colorAt(x: 0, y: 0)!.alphaComponent == 0, "Icon background must be transparent")
func iconAlpha(_ x: CGFloat, _ y: CGFloat) -> CGFloat {
    representation.colorAt(x: Int(x / 18 * CGFloat(representation.pixelsWide)),
                           y: Int(y / 18 * CGFloat(representation.pixelsHigh)))!.alphaComponent
}
for y in 2...15 {
    check(iconAlpha(4, CGFloat(y)) > 0.8, "Bridge B must retain its continuous stem at menu-bar scale")
}
check(iconAlpha(9, 6) < 0.1 && iconAlpha(9, 13) < 0.1,
      "Bridge B must retain both transparent counters at menu-bar scale")
if let destination = ProcessInfo.processInfo.environment["BRIDGE_ICON_RENDER_DIR"] {
    let directory = URL(fileURLWithPath: destination, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    for (name, icon) in [("menu-bar", image), ("open-bridge", bridgeMenuIcon)] {
        let bitmap = NSBitmapImageRep(data: icon.tiffRepresentation!)!
        try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent("\(name).png"))
    }
}

// Favorites remain bounded while the independent native strip handles a future
// provider catalog without inventing adapters or expanding the menu card.
var allProviders = fixture.settings
allProviders.claudeEnabled = true
allProviders.cursorEnabled = true
allProviders.opencodeEnabled = true
check(allProviders.enabledProviders == ["codex", "claude", "cursor", "opencode"],
      "Cursor appears immediately after Claude in both switcher and Overview")
allProviders.pinnedProviders = ["cursor", "codex", "cursor", "claude", "opencode"]
check(allProviders.normalizedPinnedProviders == ["cursor", "codex", "claude", "opencode"], "A fourth unique favorite is preserved")
check(allProviders.visibleProviders == ["cursor", "codex", "claude", "opencode"], "All selected favorites appear in order")
allProviders.antigravityEnabled = true
check(allProviders.enabledProviders.last == "antigravity", "Antigravity is collected after OpenCode once enabled")
check(providerName("antigravity") == "Antigravity", "Antigravity has its own display name")
check(accountFallback("antigravity") == "Your agy sign-in" && accountFallback("claude") == "Account unavailable", "Only Antigravity names its CLI sign-in when no account is reported")
var olderDaemon = fixture.settings
olderDaemon.antigravityEnabled = nil
check(!olderDaemon.isProviderEnabled("antigravity"), "A daemon that predates Antigravity leaves it off")
var legacySettings = fixture.settings
legacySettings.pinnedProviders = nil
check(legacySettings.visibleProviders.prefix(2) == ["codex", "claude"], "Old payloads show the default Codex and Claude favorites")
var emptyFavorites = fixture.settings
emptyFavorites.pinnedProviders = []
emptyFavorites.codexEnabled = false
check(emptyFavorites.visibleProviders.isEmpty && emptyFavorites.activeProvider == nil, "Empty favorites and disabled providers leave Overview as the only surface")

var pickedProvider = ""
let manyProviders = (1...69).map { "provider-\($0)" }
let switcher = ProviderSwitcherView(providers: manyProviders, selection: "overview") { pickedProvider = $0 }
switcher.layoutSubtreeIfNeeded()
check(switcher.frame.width == 350 && switcher.intrinsicContentSize.width == 350, "Overflow never expands the 350pt widget")
check(switcher.buttons.count == 70 && switcher.buttons[0].title == "Overview", "Overview stays fixed ahead of all 69 synthetic names")
check(switcher.buttons.dropFirst().allSatisfy { $0.frame.width >= ProviderSwitcherView.minimumProviderWidth }, "Provider titles retain a comfortable minimum width")
let longNameSwitcher = ProviderSwitcherView(
    providers: ["codex", "claude", "cursor", "a-provider-name-that-must-never-widen-the-default-slots"],
    selection: "overview") { _ in }
longNameSwitcher.layoutSubtreeIfNeeded()
let defaultProviderFrames = Array(longNameSwitcher.buttons.dropFirst().prefix(3)).map(\.frame)
check(defaultProviderFrames.count == 3 && defaultProviderFrames.last!.maxX <= longNameSwitcher.testViewportWidth,
      "Codex, Claude, and Cursor fit fully before overflow arrows")
check(Set(defaultProviderFrames.map(\.width)).count == 1 && longNameSwitcher.buttons.last?.toolTip != nil,
      "A later long provider truncates with a tooltip instead of widening the three default slots")
let navigation = longNameSwitcher.testNavigationFrames
check(navigation.previous.minX == 6 && 350 - navigation.next.maxX == 6,
      "Navigation arrows have matching outer gutters")
check(navigation.overview.minX - navigation.previous.maxX == 4 && navigation.next.minX - navigation.viewport.maxX == 4,
      "Both arrows have equal space beside the tab group")
check(navigation.viewport.minX - navigation.overview.maxX == 2 && defaultProviderFrames.allSatisfy { $0.width == 72 },
      "Three equal provider slots and the Overview gap fit between padded arrows")
check(longNameSwitcher.buttons[0].intrinsicContentSize.width <= navigation.overview.width,
      "The Overview title fits its padded segment without truncation")
check(switcher.testMaximumOffset > 0 && !switcher.testArrowState.previous && switcher.testArrowState.next, "Overflow starts clamped with only the forward arrow enabled")
switcher.testScrollBackward()
check(switcher.testScrollOffset == 0, "The back arrow is a no-op at the beginning")
for _ in 0..<100 { switcher.testScrollForward() }
check(switcher.testScrollOffset == switcher.testMaximumOffset && switcher.testArrowState.previous && !switcher.testArrowState.next, "Repeated arrows reach and clamp at the end")
switcher.testScrollForward()
check(switcher.testScrollOffset == switcher.testMaximumOffset, "The forward arrow is a no-op at the end")
switcher.update(providers: manyProviders, selection: "provider-69") { pickedProvider = $0 }
check(switcher.testScrollOffset == switcher.testMaximumOffset, "Selecting an offscreen provider reveals the final segment")
let preservedOffset = switcher.testMaximumOffset / 2
switcher.testSetScrollOffset(preservedOffset)
switcher.testScrollByWheelDelta(12)
check(abs(switcher.testScrollOffset - (preservedOffset - 12)) < 0.5, "A positive native wheel delta scrolls toward the leading providers")
switcher.testScrollByWheelDelta(-12)
check(abs(switcher.testScrollOffset - preservedOffset) < 0.5, "A negative native wheel delta scrolls toward later providers")
switcher.update(providers: manyProviders, selection: "provider-69") { pickedProvider = $0 }
check(abs(switcher.testScrollOffset - preservedOffset) < 0.5, "Repeated polling snapshots preserve manual horizontal scroll")
switcher.buttons[69].performClick(nil)
check(pickedProvider == "provider-69", "Synthetic overflow selection dispatches the provider ID")

// Exercise paging in the same tracking run-loop mode as an open NSMenu. Wheel
// input and a click must cancel motion so their real hit targets never drift.
func runTrackingUntil(timeout: TimeInterval = 1, _ complete: () -> Bool) {
    let deadline = ProcessInfo.processInfo.systemUptime + timeout
    repeat {
        // AppKit may stop an individual run while realizing a hidden window.
        CFRunLoopRunInMode(CFRunLoopMode(RunLoop.Mode.eventTracking.rawValue as CFString), 0.01, false)
    } while !complete() && ProcessInfo.processInfo.systemUptime < deadline
}
let pagingWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 350, height: 30),
    styleMask: [.borderless], backing: .buffered, defer: false)
let animatedSwitcher = ProviderSwitcherView(providers: manyProviders, selection: "overview") { _ in }
pagingWindow.contentView = animatedSwitcher
animatedSwitcher.layoutSubtreeIfNeeded()
animatedSwitcher.testScrollForward()
if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
    check(animatedSwitcher.testScrollAnimating && animatedSwitcher.testScrollOffset == 0,
          "Arrow paging starts from the actual clip origin without jumping its hit targets")
}
runTrackingUntil { animatedSwitcher.testScrollOffset > 0 }
check(animatedSwitcher.testScrollOffset > 0 && animatedSwitcher.testScrollOffset <= animatedSwitcher.testViewportWidth,
      "Arrow paging advances within its bounds during native menu tracking: offset=\(animatedSwitcher.testScrollOffset), viewport=\(animatedSwitcher.testViewportWidth), running=\(animatedSwitcher.testScrollAnimating)")
animatedSwitcher.testScrollByWheelDelta(12)
let interruptedOffset = animatedSwitcher.testScrollOffset
check(!animatedSwitcher.testScrollAnimating, "Trackpad input immediately takes ownership from arrow animation")
runTrackingUntil(timeout: 0.22) { false }
check(animatedSwitcher.testScrollOffset == interruptedOffset, "A cancelled animation must never pull the reader back")
animatedSwitcher.testScrollForward()
animatedSwitcher.buttons[2].performClick(nil)
check(!animatedSwitcher.testScrollAnimating && animatedSwitcher.buttons[2].state == .on,
      "Clicking a provider cancels paging and leaves its actual selection intact")
animatedSwitcher.testScrollForward()
runTrackingUntil { !animatedSwitcher.testScrollAnimating }
check(!animatedSwitcher.testScrollAnimating && animatedSwitcher.testScrollOffset <= animatedSwitcher.testMaximumOffset,
      "Arrow paging completes and releases its timer without exceeding the viewport")
animatedSwitcher.testScrollForward()
pagingWindow.contentView = nil
check(!animatedSwitcher.testScrollAnimating, "Detaching the menu view cancels its paging timer")
check(!pagingWindow.isVisible, "Animation checks never show a test window")

let animatedState = MenuState()
animatedState.presentation = fixture
var surfaceFades = 0
var requestedProvider = ""
animatedState.surfaceChanged = { surfaceFades += 1 }
animatedState.selectProvider = { requestedProvider = $0 }
animatedState.select("cursor")
check(requestedProvider == "cursor" && surfaceFades == 0,
      "A provider change waits for its new snapshot instead of fading old content first")
animatedState.presentation.settings.selectedProvider = "cursor"
animatedState.select("cursor")
check(surfaceFades == 0, "Clicking the already selected provider must not replay the content animation")
animatedState.select("overview")
check(surfaceFades == 1 && animatedState.showingOverview, "Returning to Overview requests one content animation")

var disconnected = fixture
disconnected.settings.pinnedProviders = ["cursor"]
disconnected.settings.selectedProvider = "cursor"
disconnected.settings.cursorEnabled = false
check(disconnected.selectedUsage == nil, "A hostile cached disconnected provider exposes no quota, account, cost, or token model")
check(MenuStatus(disconnected, now: 100).accessibilityTitle.contains("disconnected"), "Disconnected status is explicit")
disconnected.settings.statusLayout = [["todayCost", "space", "used"]]
check(StatusLayout(disconnected, now: 100).usage == nil && StatusLayout(disconnected, now: 100).visibleText.contains("—")
      && StatusLayout(disconnected, now: 100).accessibilityTitle.contains("disconnected"),
      "Custom status layouts consume no cached disconnected data and announce connectivity")
let disconnectedState = MenuState()
var settingsActions = 0
disconnectedState.openSettings = { settingsActions += 1 }
disconnectedState.openSettings()
check(settingsActions == 1, "The disconnected card settings action is independently wired")
try renderMenuCardFixtures(fixture)
try renderStatusIconFixtures()
print("Menu Bar Swift checks passed: wire fixture, disabled-data isolation, favorite defaults, 69-provider bounded overflow, selection reveal, scroll preservation, countdowns, status accessibility, viewport resizing, appearance, submenu tracking, template mask")

// Every overview contribution and separate icon follows enabled favorites.
var summaryFixture = fixture
summaryFixture.settings.codexEnabled = true
summaryFixture.settings.claudeEnabled = true
summaryFixture.settings.cursorEnabled = true
summaryFixture.settings.opencodeEnabled = true
summaryFixture.settings.pinnedProviders = ["codex", "claude", "cursor"]
var summaryCodex = fixture.usage!.providers[0]
summaryCodex.provider = "codex"
summaryCodex.month.costMicrousd = Metric(value: 2_000_000, source: "estimated", status: "current")
summaryCodex.month.tokens = Metric(value: 1000, source: "measured", status: "current")
var summaryClaude = summaryCodex
summaryClaude.provider = "claude"
summaryClaude.month.costMicrousd = .unavailable
summaryClaude.month.tokens = Metric(value: 2000, source: "measured", status: "current")
summaryClaude.month.models = []
var summaryCursor = summaryCodex
summaryCursor.provider = "cursor"
summaryCursor.month.costMicrousd = Metric(value: 3_000_000, source: "reported", status: "current")
summaryCursor.month.tokens = Metric(value: 3000, source: "reported", status: "current")
var summaryOpenCode = summaryCodex
summaryOpenCode.provider = "opencode"
summaryOpenCode.month.costMicrousd = Metric(value: 100_000_000, source: "reported", status: "current")
summaryOpenCode.month.tokens = Metric(value: 100_000, source: "reported", status: "current")
summaryFixture.usage!.providers = [summaryCodex, summaryClaude, summaryCursor, summaryOpenCode]
let partialSummary = OverviewSummary(summaryFixture)
check(partialSummary.providerCount == 3 && partialSummary.costProviderCount == 2, "Enabled OpenCode does not enter the favorite summary denominator")
check(partialSummary.costLabel == "≈ $5.00", "Unfavorited spend is excluded and unknown favorites remain partial")
check(partialSummary.tokens.value == 6000 && !partialSummary.tokensPartial, "Token coverage is independent of cost coverage and excludes unfavorited tokens")
var modelSubtotalFixture = summaryFixture
modelSubtotalFixture.usage!.providers[0].month.costMicrousd = .unavailable
var pricedModel = fixture.usage!.providers[0].today.models[0]
pricedModel.costMicrousd = Metric(value: 2_000_000, source: "estimated", status: "current")
var unpricedModel = pricedModel
unpricedModel.model = "unpriced-model"
unpricedModel.costMicrousd = .unavailable
modelSubtotalFixture.usage!.providers[0].month.models = [pricedModel, unpricedModel]
modelSubtotalFixture.usage!.providers[1].month.costMicrousd = Metric(value: 1_000_000, source: "reported", status: "current")
let modelSubtotal = OverviewSummary(modelSubtotalFixture)
check(modelSubtotal.costProviderCount == 3 && modelSubtotal.providerCount == 3 && modelSubtotal.cost.value == 6_000_000,
      "Three favorites with known spend contribute, including a partially priced Codex subtotal")
check(modelSubtotal.usesModelCostSubtotal && modelSubtotal.costPartial && modelSubtotal.costLabel == "≈ $6.00",
      "Model-derived subtotals stay explicitly approximate without altering provider authority")
check(modelSubtotalFixture.usage!.providers[0].month.costMicrousd.value == nil, "The original unavailable provider total remains unchanged")
modelSubtotalFixture.usage!.providers[0].month.costMicrousd = Metric(value: 4_000_000, source: "reported", status: "current")
check(OverviewSummary(modelSubtotalFixture).cost.value == 8_000_000 && !OverviewSummary(modelSubtotalFixture).usesModelCostSubtotal,
      "An authoritative provider total takes precedence without double-counting its models")
for i in 0..<3 {
    summaryFixture.usage!.providers[i].month.costMicrousd = .unavailable
    summaryFixture.usage!.providers[i].month.models = []
}
check(OverviewSummary(summaryFixture).costLabel == "Unavailable", "All unknown cost never becomes zero")
for i in 0..<3 { summaryFixture.usage!.providers[i].month.costMicrousd = Metric(value: 0, source: "reported", status: "current") }
check(OverviewSummary(summaryFixture).costLabel == "$0.00", "Known zero remains a real zero")
summaryFixture.usage!.providers[0].month.costMicrousd.status = "stale"
check(OverviewSummary(summaryFixture).costLabel.contains("stale"), "Last-known amounts remain visibly stale")
summaryFixture.settings.claudeEnabled = false
check(OverviewSummary(summaryFixture).providerCount == 2, "Disabling a favorite removes its cached totals")
summaryFixture.settings.separateProviderIcons = true
summaryFixture.settings.pinnedProviders = ["cursor", "codex", "claude"]
check(MenuBarController.providerIDs(summaryFixture.settings) == ["cursor", "codex"], "Separate icons follow favorite order and exclude disabled favorites and enabled nonfavorites")
summaryFixture.settings.pinnedProviders!.append("opencode")
check(MenuBarController.providerIDs(summaryFixture.settings) == ["cursor", "codex", "opencode"] && OverviewSummary(summaryFixture).providerCount == 3,
      "Adding OpenCode as a favorite includes its icon and summary contribution")
summaryFixture.settings.pinnedProviders = ["cursor", "codex", "claude"]
check(!MenuBarController.providerIDs(summaryFixture.settings).contains("opencode") && OverviewSummary(summaryFixture).cost.value == 0,
      "Removing OpenCode as a favorite removes its icon and cached spend even while collection stays enabled")
summaryFixture.settings.pinnedProviders = []
check(MenuBarController.providerIDs(summaryFixture.settings).isEmpty && OverviewSummary(summaryFixture).providerCount == 0,
      "No favorites leaves no provider icons or overview summary contributions")
summaryFixture.settings.pinnedProviders = ["cursor", "codex"]
summaryFixture.settings.enabled = false
check(MenuBarController.providerIDs(summaryFixture.settings).isEmpty, "Disabling the menu removes every provider icon")
summaryFixture.settings.enabled = true
let cursorStatus = summaryFixture.forStatusProvider("cursor")
summaryFixture.settings.selectedProvider = "claude"
check(cursorStatus.settings.statusProvider == "cursor", "Each status item keeps its provider identity independently of selected tabs")
for provider in ["codex", "claude", "cursor", "opencode", "antigravity"] {
    let brand = ProviderIcon.image(provider)
    check(brand != nil && brand!.isTemplate && brand!.size == NSSize(width: 18, height: 18), "\(provider) SVG must decode as an 18pt template in the packaged native library")
    check(brand === ProviderIcon.image(provider), "Provider imagery is cached instead of re-decoded on every refresh")
    let raster = NSBitmapImageRep(data: brand!.tiffRepresentation!)!
    var visiblePixels = 0
    for y in 0..<raster.pixelsHigh {
        for x in 0..<raster.pixelsWide {
            if raster.colorAt(x: x, y: y)!.alphaComponent > 0 { visiblePixels += 1 }
        }
    }
    check(visiblePixels > 0 && visiblePixels < raster.pixelsWide * raster.pixelsHigh, "Provider SVGs must render visible artwork with a transparent background")
}
print("Overview totals and separate provider status checks passed")
var globalSelection = fixture
globalSelection.settings.selectedProvider = "claude"
globalSelection.settings.statusLayout = [["used"]]
let ownedMenu = globalSelection.forMenuProvider("codex")
check(ownedMenu.settings.activeProvider == "codex", "A background snapshot cannot move a Codex-owned menu to global Claude selection")
check(globalSelection.forMenuProvider("cursor").settings.activeProvider == "cursor", "Each menu can locally browse another provider")
check(globalSelection.forStatusProvider("codex").settings.statusLayout?.isEmpty == true, "Separate provider icons cannot disappear behind an icon-free custom layout")

var favoriteTabs = fixture.settings
favoriteTabs.opencodeEnabled = true
check(!favoriteTabs.visibleProviders.contains("opencode"), "Enabling collection alone must not add a provider tab")
favoriteTabs.pinnedProviders = ["codex", "claude", "cursor", "opencode"]
check(favoriteTabs.visibleProviders.last == "opencode", "Adding a fourth favorite reveals its tab")
favoriteTabs.opencodeEnabled = false
check(favoriteTabs.visibleProviders.last == "opencode", "An explicitly favorited disconnected provider keeps its tab")
check(quotaLabel(QuotaWindow(id: "gpt-reserve", label: "gpt-reserve Weekly", usedPercent: .unavailable, resetsAt: nil, windowMinutes: nil), provider: "codex") == "GPT Reserve Weekly", "GPT Reserve uses its proper capitalization")
check(!partialSummary.tokenLabel.contains("partial"), "Summary tokens do not repeat the coverage qualifier")

let unfavoritedOwner = fixture.forMenuProvider("opencode")
check(unfavoritedOwner.settings.activeProvider == "opencode", "Separate icons can open their own detail")
check(!unfavoritedOwner.settings.visibleProviders.contains("opencode"), "Opening a separate icon never adds an unfavorited tab")
check(quotaLabel(QuotaWindow(id: "gpt-reserve", label: "gpt reserve Weekly", usedPercent: .unavailable, resetsAt: nil, windowMinutes: nil), provider: "codex") == "GPT Reserve Weekly", "GPT Reserve normalizes spaced labels too")

let balancedSwitcher = ProviderSwitcherView(providers: ["codex", "claude", "cursor"], selection: "overview") { _ in }
balancedSwitcher.layoutSubtreeIfNeeded()
let balancedFrames = balancedSwitcher.testNavigationFrames
let lastTabRight = balancedFrames.viewport.minX + balancedSwitcher.buttons.last!.frame.maxX
check(balancedFrames.overview.minX == 16 && abs(350 - lastTabRight - 16) < 0.01,
      "Overview and the last visible favorite align with equal card gutters")
check(Set(balancedSwitcher.buttons.map { $0.frame.width }).count == 1 && balancedSwitcher.testMaximumOffset == 0,
      "Three favorites fill the available row evenly without invisible arrow space")

check(balancedSwitcher.buttons.dropFirst().allSatisfy { $0.image != nil && $0.imagePosition == .imageLeading } && balancedSwitcher.buttons[0].image == nil,
      "Every favorite carries its mark when the strip has room")
check(longNameSwitcher.buttons.allSatisfy { $0.imagePosition == .noImage }, "Marks give way before names when the strip overflows")

// The card opens Bridge for unread chats; the menu keeps its native rows, one
// symbol each, with the same keys as before.
do {
    _ = NSApplication.shared
    let owner = MenuController { _ in }
    owner.update(fixture, visible: false)
    let rows = owner.menu.items.filter { !$0.isSeparatorItem && $0 !== owner.card }
    check(owner.menu.items.first === owner.card && owner.menu.items[1].isSeparatorItem, "The card leads and a separator follows it")
    check(rows.map(\.title) == ["Model & token breakdown", "Refresh usage", "Refresh interval", "Menu bar settings…", "Open Bridge", "Quit Bridge"], "Native rows keep their order")
    check(rows.map(\.keyEquivalent) == ["", "r", "", ",", "", "q"], "Native key equivalents are unchanged")
    check(rows.allSatisfy { $0.image != nil }, "Every native row has a symbol")
    // The host sends a snapshot every 30 seconds. Nobody sees a closed card,
    // so it is built once, when the menu opens.
    let closed = owner.card.view
    owner.update(fixture, visible: false)
    check(owner.card.view === closed, "A closed card is not rebuilt by a snapshot")
    owner.menuWillOpen(owner.menu)
    check(owner.card.view !== closed, "Opening the menu builds the card from the last snapshot")
    owner.menuDidClose(owner.menu)
    owner.destroy()
}

// Extra accounts ride beside the user's own login. The own login stays the
// provider's row even when the host lists an account first, and every
// account keeps its own name and limits.
let accountJSON = """
{"settings":{"schemaVersion":1,"enabled":true,"codexEnabled":true,"claudeEnabled":true,"cursorEnabled":false,"opencodeEnabled":false,
 "selectedProvider":"claude","pinnedProviders":["claude"],"opencodeWorkspace":null,"displayMode":"used","quotaWindow":"auto","showAccount":true,
 "showTokens":true,"showCost":true,"refreshSeconds":300},
 "usage":{"schemaVersion":1,"generatedAt":1,"providers":[
  {"schemaVersion":1,"generatedAt":1,"provider":"claude","account":"me@personal.test","plan":"Claude Max","observedAt":1,"accountId":"personal","accountLabel":"Personal",
   "windows":[{"id":"session","label":"5-hour","usedPercent":{"value":41,"source":"reported","status":"current"},"resetsAt":null,"windowMinutes":300}],
   "today":{"tokens":{"status":"unavailable"},"costMicrousd":{"status":"unavailable"},"models":[]},
   "month":{"tokens":{"status":"unavailable"},"costMicrousd":{"status":"unavailable"},"models":[]},"coverage":"Account limits only","error":null},
  {"schemaVersion":1,"generatedAt":1,"provider":"claude","account":"me@team.test","plan":"Claude Team","observedAt":1,
   "windows":[{"id":"session","label":"5-hour","usedPercent":{"value":7,"source":"reported","status":"current"},"resetsAt":null,"windowMinutes":300}],
   "today":{"tokens":{"status":"unavailable"},"costMicrousd":{"status":"unavailable"},"models":[]},
   "month":{"tokens":{"status":"unavailable"},"costMicrousd":{"status":"unavailable"},"models":[]},"coverage":"Recorded on this Mac","error":null},
  {"schemaVersion":1,"generatedAt":1,"provider":"claude","account":"me@personal.test","plan":"Claude Max","observedAt":1,"accountId":"personal","accountLabel":"Personal",
   "windows":[],"today":{"tokens":{"status":"unavailable"},"costMicrousd":{"status":"unavailable"},"models":[]},
   "month":{"tokens":{"status":"unavailable"},"costMicrousd":{"status":"unavailable"},"models":[]},"coverage":"dup","error":null}
 ]},"refreshing":false,"error":null}
"""
let accounts = try JSONDecoder().decode(Presentation.self, from: Data(accountJSON.utf8))
check(accounts.selectedUsage?.account == "me@team.test", "An extra account never replaces the own login's row")
check(accounts.statusUsage?.account == "me@team.test", "The status item reads the own login")
check(accounts.accountUsages("claude").map { $0.title } == ["Claude · Personal"], "Each account is listed once, under its provider")
check(accounts.accountUsages("claude").first?.windows.first?.usedPercent.current == 41, "An account keeps its own limits")
check(accounts.accountUsages("codex").isEmpty, "Accounts stay under their own provider")
check(accounts.selectedUsage?.title == "Claude", "The own login keeps the provider's name")
let accountState = MenuState()
accountState.presentation = accounts
for overview in [true, false] {
    accountState.showingOverview = overview
    let hosting = NSHostingView(rootView: MenuCard(state: accountState))
    hosting.layoutSubtreeIfNeeded()
    check(hosting.fittingSize.height > 0, "The card renders with an account in \(overview ? "overview" : "detail")")
}
