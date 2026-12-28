/** What the user sent besides words, read from a user turn's payload. */

import { windowLabel } from "../windowLabel";

/**
 * A live event carries its `data` at the top; a stored forest entry keeps the
 * event's `data` object, so after a reload the fields sit one level down.
 */
function attachedList(data: Record<string, unknown>, field: "attachments" | "windows"): unknown[] {
  const nested = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>)[field] : undefined;
  const list = data[field] ?? nested;
  return Array.isArray(list) ? list : [];
}

/**
 * Image attachments persisted on a user turn, as renderable data URIs.
 *
 * The backend stamps `data.attachments = [{mediaType, dataUri}]` onto the
 * user's message event so the conversation can re-render what was sent after
 * a reload. Malformed payloads return [] — a bad attachment must never be
 * able to break the transcript row it rides on.
 */
export function attachmentUris(data: Record<string, unknown>): string[] {
  return attachedList(data, "attachments").flatMap(attachment => {
    const dataUri = (attachment as { dataUri?: unknown } | null)?.dataUri;
    return typeof dataUri === "string" && dataUri.startsWith("data:image/") ? [dataUri] : [];
  });
}

/** The windows sent with a user turn (Appshots), by name: `data.windows = [{appName, windowTitle}]`. */
export function attachedWindowLabels(data: Record<string, unknown>): string[] {
  return attachedList(data, "windows").flatMap(window => {
    const { appName, windowTitle } = (window ?? {}) as { appName?: unknown; windowTitle?: unknown };
    return typeof appName === "string" ? [windowLabel({ appName, windowTitle: typeof windowTitle === "string" ? windowTitle : "" })] : [];
  });
}

/** Whether a user turn with no words still sent something to show. */
export function hasAttached(data: Record<string, unknown>): boolean {
  return attachmentUris(data).length > 0 || attachedWindowLabels(data).length > 0;
}
