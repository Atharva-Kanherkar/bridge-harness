// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  RECENT_CHAT_MS, appshotAttachment, appshotCaret, appshotTargetKey, hasPicture, parseAppshotTarget, pendingAttachments, resolveAppshotDestination, turnWindows, windowLabel,
  type AppshotEvent, type AppshotRouting, type AppshotTarget,
} from "./appshots";

const NOW = 1_000_000;
const routing = (overrides: Partial<AppshotRouting> = {}): AppshotRouting => ({
  caret: null,
  lastUsed: null,
  currentChat: null,
  liveSessions: new Set(["a", "b", "side"]),
  nowMs: NOW,
  ...overrides,
});
const chat = (sessionId: string): AppshotTarget => ({ kind: "chat", sessionId });
const NEW: AppshotTarget = { kind: "newChat" };

describe("resolveAppshotDestination, Automatic", () => {
  it("sends it to the chat with the caret", () => {
    expect(resolveAppshotDestination("automatic", routing({ caret: chat("a"), lastUsed: { sessionId: "b", atMs: NOW } }))).toEqual({ target: chat("a"), notice: null });
  });

  it("sends it to the new-chat and side-chat composers with the caret", () => {
    expect(resolveAppshotDestination("automatic", routing({ caret: NEW, lastUsed: { sessionId: "b", atMs: NOW } })).target).toEqual(NEW);
    expect(resolveAppshotDestination("automatic", routing({ caret: { kind: "aside", sessionId: "side" } })).target).toEqual({ kind: "aside", sessionId: "side" });
  });

  it("uses the chat used in the last 60 seconds when no caret is active", () => {
    expect(resolveAppshotDestination("automatic", routing({ lastUsed: { sessionId: "b", atMs: NOW - RECENT_CHAT_MS } })).target).toEqual(chat("b"));
  });

  it("starts a new chat once the last chat is older than 60 seconds", () => {
    expect(resolveAppshotDestination("automatic", routing({ lastUsed: { sessionId: "b", atMs: NOW - RECENT_CHAT_MS - 1 } })).target).toEqual(NEW);
  });

  it("starts a new chat with no caret and no recent chat, even with a chat open", () => {
    expect(resolveAppshotDestination("automatic", routing({ currentChat: "a" }))).toEqual({ target: NEW, notice: null });
  });

  it("never sends it to a closed chat", () => {
    const closed = routing({ caret: chat("gone"), lastUsed: { sessionId: "gone", atMs: NOW } });
    expect(resolveAppshotDestination("automatic", closed).target).toEqual(NEW);
    expect(resolveAppshotDestination("automatic", { ...closed, lastUsed: { sessionId: "b", atMs: NOW } }).target).toEqual(chat("b"));
  });
});

describe("resolveAppshotDestination, Current chat and New chat", () => {
  it("Current chat uses the open chat, whatever has the caret", () => {
    expect(resolveAppshotDestination("current_chat", routing({ currentChat: "a", caret: chat("b") }))).toEqual({ target: chat("a"), notice: null });
  });

  it("Current chat with no open chat starts a new one and says so", () => {
    const choice = resolveAppshotDestination("current_chat", routing({ caret: chat("b") }));
    expect(choice.target).toEqual(NEW);
    expect(choice.notice).toMatch(/new chat/);
    expect(resolveAppshotDestination("current_chat", routing({ currentChat: "gone" })).target).toEqual(NEW);
  });

  it("New chat is always a new chat", () => {
    expect(resolveAppshotDestination("new_chat", routing({ caret: chat("a"), currentChat: "a", lastUsed: { sessionId: "a", atMs: NOW } }))).toEqual({ target: NEW, notice: null });
  });
});

const shot = (overrides: Partial<AppshotEvent> = {}): AppshotEvent => ({
  appName: "Safari",
  bundleId: "com.apple.Safari",
  windowTitle: "PAY-19 · Linear",
  text: "Invoice totals are off by one cent",
  image: { mediaType: "image/png", base64Data: "iVBOR" },
  refused: null,
  noPicture: null,
  ...overrides,
});

describe("appshotAttachment", () => {
  it("carries the picture and the text", () => {
    const made = appshotAttachment(shot(), "x");
    if ("refused" in made) throw new Error(made.refused);
    expect(made.attachment.dataUri).toBe("data:image/png;base64,iVBOR");
    expect(made.attachment.window).toEqual({ appName: "Safari", bundleId: "com.apple.Safari", windowTitle: "PAY-19 · Linear", text: "Invoice totals are off by one cent" });
    expect(made.notice).toBeNull();
    expect(hasPicture(made.attachment)).toBe(true);
  });

  it("attaches the text alone and says what is missing", () => {
    const made = appshotAttachment(shot({ image: null, noPicture: "Allow Screen Recording." }), "x");
    if ("refused" in made) throw new Error(made.refused);
    expect(hasPicture(made.attachment)).toBe(false);
    expect(made.notice).toBe("Allow Screen Recording.");
  });

  it("attaches the picture alone and says the app shared no text", () => {
    const made = appshotAttachment(shot({ text: "  " }), "x");
    if ("refused" in made) throw new Error(made.refused);
    expect(made.attachment.window?.text).toBeNull();
    expect(made.notice).toMatch(/Safari shares no text/);
  });

  it("attaches nothing when both are missing or the window was refused", () => {
    expect(appshotAttachment(shot({ image: null, text: null, noPicture: "No window." }), "x")).toEqual({ refused: "No window." });
    expect(appshotAttachment(shot({ refused: "Bridge never captures a password manager." }), "x")).toEqual({ refused: "Bridge never captures a password manager." });
  });
});

describe("turnWindows", () => {
  it("sends the windows of a send and leaves plain images out", () => {
    const made = appshotAttachment(shot({ image: null }), "w");
    if ("refused" in made) throw new Error(made.refused);
    const image = { id: "i", mediaType: "image/png", dataUri: "data:image/png;base64,AA" };
    expect(turnWindows([image, made.attachment])).toEqual([{ bundleId: "com.apple.Safari", appName: "Safari", windowTitle: "PAY-19 · Linear", text: "Invoice totals are off by one cent" }]);
    expect(hasPicture(image)).toBe(true);
  });
});

describe("target keys", () => {
  it("round-trip every composer", () => {
    for (const target of [chat("a:b"), NEW, { kind: "aside", sessionId: "side" } as AppshotTarget]) {
      expect(parseAppshotTarget(appshotTargetKey(target))).toEqual(target);
    }
    expect(parseAppshotTarget("other")).toBeNull();
    expect(parseAppshotTarget(null)).toBeNull();
  });

  it("labels a window by app and title", () => {
    expect(windowLabel({ appName: "Terminal", windowTitle: "" })).toBe("Terminal");
    expect(windowLabel({ appName: "Safari", windowTitle: "Docs" })).toBe("Safari · Docs");
    expect(windowLabel({ appName: "Bridge", windowTitle: "Bridge" })).toBe("Bridge");
  });
});

describe("appshotCaret", () => {
  afterEach(() => { document.body.innerHTML = ""; });
  const composer = (target: AppshotTarget) => {
    const form = document.createElement("form");
    const field = document.createElement("textarea");
    field.dataset.appshotTarget = appshotTargetKey(target);
    form.append(field);
    document.body.append(form);
    return field;
  };

  it("reads the focused composer, not the one remembered before it changed chats", () => {
    const field = composer(chat("a"));
    field.focus();
    field.dataset.appshotTarget = appshotTargetKey(chat("b"));
    expect(appshotCaret(chat("a"))).toEqual(chat("b"));
  });

  it("keeps the remembered composer only while it is on screen", () => {
    const field = composer(chat("a"));
    expect(appshotCaret(chat("a"))).toEqual(chat("a"));
    field.form!.remove();
    expect(appshotCaret(chat("a"))).toBeNull();
    expect(appshotCaret(null)).toBeNull();
  });
});

describe("pendingAttachments", () => {
  it("names a window sent without a picture", () => {
    const window = { appName: "Safari", bundleId: "s", windowTitle: "Docs", text: "body" };
    const attachment = { id: "1", name: "Safari", dataUri: "", window } as unknown as Parameters<typeof pendingAttachments>[0][number];
    expect(pendingAttachments([attachment])).toEqual({ attachments: [], windows: ["Safari · Docs"] });
  });
});
