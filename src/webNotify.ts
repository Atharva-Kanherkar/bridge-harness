export const WEB_NOTIFICATION_OPEN = "bridge:web-notification-open";

let permissionRequest: Promise<NotificationPermission> | null = null;

export function webCanPostBanners(): boolean {
  return typeof Notification !== "undefined" && Notification.permission !== "denied";
}

export async function notifyInBrowser(title: string, body: string, sessionId?: string): Promise<void> {
  if (typeof Notification === "undefined") return;
  let permission = Notification.permission;
  if (permission === "default") {
    permissionRequest ??= Notification.requestPermission();
    permission = await permissionRequest;
  }
  if (permission !== "granted") return;
  const notification = new Notification(title, { body, ...(sessionId ? { tag: sessionId } : {}) });
  notification.onclick = () => {
    window.focus();
    if (sessionId) window.dispatchEvent(new CustomEvent(WEB_NOTIFICATION_OPEN, { detail: { sessionId } }));
    notification.close();
  };
}

export function resetWebNotify(): void {
  permissionRequest = null;
}
