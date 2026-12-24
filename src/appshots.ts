// Appshots: both Option keys attach the front app's window to a chat. The Mac
// app captures it; this decides which composer gets it and what the person is
// told. Everything here is pure, so the destination rules are testable.

import type { AppshotDestination, TurnWindow } from "./protocol/generated/protocol";
import type { ComposerAttachment } from "./pasteAttachments";

/** What the desktop shell emits after both Option keys: a window, or why there is none. */
export type AppshotEvent = {
  appName: string;
  bundleId: string;
  windowTitle: string;
  text: string | null;
  image: { mediaType: string; base64Data: string } | null;
  refused: string | null;
  noPicture: string | null;
};

export const APPSHOT_EVENT = "bridge-appshot";

/** A composer that can take an appshot. */
export type AppshotTarget =
  | { kind: "chat"; sessionId: string }
  | { kind: "aside"; sessionId: string }
  | { kind: "newChat" };

/** How long a chat counts as just used, for Automatic. */
export const RECENT_CHAT_MS = 60_000;

export type AppshotRouting = {
  /** The composer with focus, or the one that had it when Bridge left the front. */
  caret: AppshotTarget | null;
  /** The last chat typed in or sent to. */
  lastUsed: { sessionId: string; atMs: number } | null;
  /** The chat open in the main window. */
  currentChat: string | null;
  /** Chats that still exist. A closed chat is never a destination. */
  liveSessions: ReadonlySet<string>;
  nowMs: number;
};

export type AppshotDestinationChoice = { target: AppshotTarget; notice: string | null };

const NO_CURRENT_CHAT = "No open chat can take an appshot, so it went to a new chat.";

/** Bridge's own window is captured as a picture only. */
const BRIDGE_BUNDLE_ID = "dev.bridge.deck";

function live(target: AppshotTarget | null, sessions: ReadonlySet<string>): target is AppshotTarget {
  if (!target) return false;
  return target.kind === "newChat" || sessions.has(target.sessionId);
}

export function resolveAppshotDestination(setting: AppshotDestination, routing: AppshotRouting): AppshotDestinationChoice {
  if (setting === "new_chat") return { target: { kind: "newChat" }, notice: null };
  if (setting === "current_chat") {
    if (routing.currentChat && routing.liveSessions.has(routing.currentChat)) {
      return { target: { kind: "chat", sessionId: routing.currentChat }, notice: null };
    }
    return { target: { kind: "newChat" }, notice: NO_CURRENT_CHAT };
  }
  if (live(routing.caret, routing.liveSessions)) return { target: routing.caret, notice: null };
  const recent = routing.lastUsed;
  if (recent && routing.liveSessions.has(recent.sessionId) && routing.nowMs - recent.atMs <= RECENT_CHAT_MS) {
    return { target: { kind: "chat", sessionId: recent.sessionId }, notice: null };
  }
  return { target: { kind: "newChat" }, notice: null };
}

/** The window an attachment came from, and the text the agent gets with it. */
export type AttachedWindow = {
  appName: string;
  bundleId: string;
  windowTitle: string;
  text: string | null;
};

/**
 * The appshot as a composer attachment, or the reason nothing was attached.
 * An attachment with no picture has an empty `dataUri`: it carries only text.
 */
export function appshotAttachment(event: AppshotEvent, id: string): { attachment: ComposerAttachment; notice: string | null } | { refused: string } {
  if (event.refused) return { refused: event.refused };
  const text = event.text?.trim() ? event.text : null;
  if (!event.image && !text) return { refused: event.noPicture ?? `Bridge could not read ${event.appName || "that window"}.` };
  const window: AttachedWindow = { appName: event.appName, bundleId: event.bundleId, windowTitle: event.windowTitle, text };
  const attachment: ComposerAttachment = event.image
    ? { id, mediaType: event.image.mediaType, dataUri: `data:${event.image.mediaType};base64,${event.image.base64Data}`, window }
    : { id, mediaType: "text/plain", dataUri: "", window };
  const notice = !event.image
    ? event.noPicture ?? "Only the window's text was attached."
    : !text && event.bundleId !== BRIDGE_BUNDLE_ID
      ? `${event.appName || "That app"} shares no text, so only the picture was attached.`
      : null;
  return { attachment, notice };
}

/** True when the attachment has a picture to send. */
export function hasPicture(attachment: ComposerAttachment): boolean {
  return attachment.dataUri.startsWith("data:image/");
}

/** The windows of a send, for `sessions/submit_input`. */
export function turnWindows(attachments: readonly ComposerAttachment[]): TurnWindow[] {
  return attachments.flatMap(attachment => attachment.window
    ? [{ bundleId: attachment.window.bundleId, appName: attachment.window.appName, windowTitle: attachment.window.windowTitle, text: attachment.window.text }]
    : []);
}

/** The window's title, or "" when it only repeats the app's name, as Bridge's own does. */
export function distinctTitle(window: Pick<AttachedWindow, "appName" | "windowTitle">): string {
  const title = window.windowTitle.trim();
  return title === window.appName.trim() ? "" : title;
}

/** "Safari · PAY-19 · Linear", or the app alone when the title adds nothing. */
export function windowLabel(window: Pick<AttachedWindow, "appName" | "windowTitle">): string {
  const title = distinctTitle(window);
  return title ? `${window.appName} · ${title}` : window.appName;
}

/** What an optimistic bubble shows of a send's attachments: its pictures, and its windows by name. */
export function pendingAttachments(attachments: readonly ComposerAttachment[]): { attachments: string[]; windows: string[] } {
  return {
    attachments: attachments.filter(hasPicture).map(item => item.dataUri),
    windows: attachments.flatMap(item => item.window ? [windowLabel(item.window)] : []),
  };
}

/** The `data-appshot-target` value of a composer. */
export function appshotTargetKey(target: AppshotTarget): string {
  return target.kind === "newChat" ? "new" : `${target.kind}:${target.sessionId}`;
}

/** The composer `node` is in, if it takes appshots. */
export function appshotTargetOf(node: EventTarget | null): AppshotTarget | null {
  return node instanceof Element
    ? parseAppshotTarget(node.closest("form")?.querySelector("[data-appshot-target]")?.getAttribute("data-appshot-target"))
    : null;
}

/** The field of the composer `target`, when it is on screen. */
export function appshotField(target: AppshotTarget): HTMLTextAreaElement | null {
  const key = appshotTargetKey(target);
  return [...document.querySelectorAll<HTMLTextAreaElement>("[data-appshot-target]")].find(field => field.dataset.appshotTarget === key) ?? null;
}

/**
 * The composer with the caret now. Focus alone decides when it is in one: a
 * composer changes chats without a focus event. Otherwise the remembered one
 * counts only while it is on screen, since an unmounted field never blurs.
 */
export function appshotCaret(remembered: AppshotTarget | null): AppshotTarget | null {
  return appshotTargetOf(document.activeElement) ?? (remembered && appshotField(remembered) ? remembered : null);
}

export function parseAppshotTarget(key: string | null | undefined): AppshotTarget | null {
  if (key === "new") return { kind: "newChat" };
  const match = /^(chat|aside):(.+)$/.exec(key ?? "");
  if (!match) return null;
  return { kind: match[1] as "chat" | "aside", sessionId: match[2] };
}
