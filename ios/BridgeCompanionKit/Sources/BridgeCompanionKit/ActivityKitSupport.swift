#if canImport(ActivityKit) && os(iOS)
import ActivityKit

/// The app and the island widget share this type, so a push-to-start naming
/// `BridgeActivityAttributes` lands in the widget's Live Activity.
extension BridgeActivityAttributes: ActivityAttributes {}
#endif
