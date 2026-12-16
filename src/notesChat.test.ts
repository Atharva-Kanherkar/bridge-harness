// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { NOTES_ASK_ORIGIN_KEY, notesPanelChats, originChat, readAskOriginChat, writeAskOriginChat } from "./notesChat";

afterEach(() => localStorage.clear());

const note = (createdBy: string, lastActor = createdBy) => ({ createdBy, lastActor });
const sessions = [
  { id: "chat-1", kind: "chat" },
  { id: "notes-chat", kind: "chat" },
  { id: "hidden", kind: "briefing" as const },
];

it("reads the chat from who created the page, else from an agent's last edit", () => {
  expect(originChat(note("agent:claude:chat-1"))).toEqual({ harness: "claude", sessionId: "chat-1" });
  expect(originChat(note("person", "agent:codex:chat-2"))).toEqual({ harness: "codex", sessionId: "chat-2" });
  expect(originChat(note("agent:claude:chat-1", "agent:codex:chat-2"))?.sessionId).toBe("chat-1");
  expect(originChat(note("person"))).toBeNull();
  expect(originChat(note("file-import"))).toBeNull();
  expect(originChat(note("agent:claude"))).toBeNull();
});

it("asks the chat that wrote the page by default", () => {
  const { origin, target } = notesPanelChats(note("agent:claude:chat-1"), sessions, "notes-chat", true);
  expect(origin?.id).toBe("chat-1");
  expect(target?.id).toBe("chat-1");
});

it("still offers that chat, but asks the Notes chat, when the person switched", () => {
  const { origin, target } = notesPanelChats(note("agent:claude:chat-1"), sessions, "notes-chat", false);
  expect(origin?.id).toBe("chat-1");
  expect(target).toBeUndefined();
});

it("offers nothing for a page a person wrote, a chat that is gone or hidden, or the Notes chat itself", () => {
  expect(notesPanelChats(note("person"), sessions, "notes-chat", true)).toEqual({ origin: undefined, target: undefined });
  expect(notesPanelChats(note("agent:claude:archived"), sessions, "notes-chat", true).origin).toBeUndefined();
  expect(notesPanelChats(note("agent:claude:hidden"), sessions, "notes-chat", true).origin).toBeUndefined();
  expect(notesPanelChats(note("agent:claude:notes-chat"), sessions, "notes-chat", true).origin).toBeUndefined();
  expect(notesPanelChats(null, sessions, "notes-chat", true).origin).toBeUndefined();
});

it("defaults to the page's chat and remembers turning it off", () => {
  expect(readAskOriginChat()).toBe(true);
  writeAskOriginChat(false);
  expect(localStorage.getItem(NOTES_ASK_ORIGIN_KEY)).toBe("0");
  expect(readAskOriginChat()).toBe(false);
  writeAskOriginChat(true);
  expect(readAskOriginChat()).toBe(true);
});
