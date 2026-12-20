import { NOTIFY_EVENT } from "./nativeNotify";
import { activeWebDaemon } from "./webDaemon";
import { notifyInBrowser } from "./webNotify";

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let focused = typeof document !== "undefined" ? document.hasFocus() : true;
if (typeof window !== "undefined") {
  window.addEventListener("focus", () => { focused = true; });
  window.addEventListener("blur", () => { focused = false; });
}

export function isBridgeFocused(): boolean {
  return focused;
}

export async function notifyAttention(
  title: string,
  body: string,
  context: { sessionId?: string; approvalEventId?: number | null } = {},
): Promise<void> {
  if (isBridgeFocused()) return;
  if (!isTauri()) {
    if (activeWebDaemon()) await notifyInBrowser(title, body, context.sessionId);
    return;
  }
  const { emit } = await import("@tauri-apps/api/event");
  await emit(NOTIFY_EVENT, { title, body, sessionId: context.sessionId ?? null, approvalEventId: context.approvalEventId ?? null });
}
