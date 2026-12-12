// OS banners with Allow once / Decline / Open (src-tauri/src/notifications.rs).
//
// Core's attention ledger says when a session starts waiting on you, and which
// approval it is; the webview hands that to the shell, which posts a banner
// with action buttons (notify-rust on Linux, Notification Center on macOS). A
// clicked action comes back here and resolves through
// `bridgeApi.resolveApproval`, the same call the in-app card makes.

export const NOTIFY_EVENT = "bridge-native-notify";
export const ACTION_EVENT = "bridge-notification-action";

export type NotificationAction =
  | { action: "allow-once" | "decline"; sessionId: string; eventId: number }
  | { action: "open"; sessionId: string; eventId: number | null };

export function parseNotificationAction(raw: unknown): NotificationAction | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.sessionId !== "string" || !value.sessionId) return null;
  const eventId = typeof value.eventId === "number" && Number.isFinite(value.eventId) ? value.eventId : null;
  if (value.action === "open") return { action: "open", sessionId: value.sessionId, eventId };
  if ((value.action === "allow-once" || value.action === "decline") && eventId !== null) {
    return { action: value.action, sessionId: value.sessionId, eventId };
  }
  return null;
}

// Whether macOS shows Bridge's banners (src-tauri/src/notifications.rs). The
// shell asks for permission at launch and answers PERMISSION_REQUEST_EVENT
// with PERMISSION_EVENT; only the macOS shell answers.
export const PERMISSION_EVENT = "bridge-notification-permission";
export const PERMISSION_REQUEST_EVENT = "bridge-notification-permission-request";

export type BannerPermissionStatus = "allowed" | "off" | "notAsked" | "unavailable";
/** `appName` is what System Settings lists the banners under: "Bridge (dev)" for `tauri dev`. */
export type BannerPermission = { status: BannerPermissionStatus; appName: string };

const BANNER_STATUSES: readonly BannerPermissionStatus[] = ["allowed", "off", "notAsked", "unavailable"];

export function parseBannerPermission(raw: unknown): BannerPermission | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const status = BANNER_STATUSES.find(known => known === value.status);
  if (!status) return null;
  return { status, appName: typeof value.appName === "string" && value.appName ? value.appName : "Bridge" };
}

/** What Send test banner posts. No chat, so it has no buttons. */
export const TEST_BANNER = {
  title: "Bridge banners are on",
  body: "This is how Bridge reaches you while you are in another app.",
  sessionId: null,
  approvalEventId: null,
};
