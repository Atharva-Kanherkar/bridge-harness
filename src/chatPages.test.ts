// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { CHAT_PAGES_KEY, chatOfActor, MAX_CHAT_PAGES, pageOpenings, pageRequests, parseChatPages, readChatPage, rememberChatPage, resetChatPagesCache } from "./chatPages";

beforeEach(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } } });
  resetChatPagesCache();
});

it("remembers one page per chat, across a restart", () => {
  rememberChatPage("a", "page-1", 1);
  rememberChatPage("b", "page-2", 2);
  rememberChatPage("a", "page-3", 3);
  resetChatPagesCache();
  expect([readChatPage("a"), readChatPage("b"), readChatPage("c"), readChatPage(null)]).toEqual(["page-3", "page-2", null, null]);
});

it("forgets the chats touched longest ago past the cap", () => {
  for (let index = 0; index <= MAX_CHAT_PAGES; index += 1) rememberChatPage(`chat-${index}`, "page", index);
  expect(readChatPage("chat-0")).toBeNull();
  expect(readChatPage("chat-1")).toBe("page");
  expect(Object.keys(JSON.parse(localStorage.getItem(CHAT_PAGES_KEY)!) as object)).toHaveLength(MAX_CHAT_PAGES);
});

it("reads a damaged record as nothing, and keeps the entries that are whole", () => {
  for (const raw of [null, "", "{", "[]", "7", "null"]) expect(parseChatPages(raw)).toEqual({});
  expect(parseChatPages(JSON.stringify({ a: { page: "p", at: 1 }, b: { page: 7, at: 1 }, c: null, d: { page: "p" } }))).toEqual({ a: { page: "p", at: 1 } });
});

it("keeps the page for this session when storage refuses it", () => {
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
  rememberChatPage("a", "page-1");
  expect(readChatPage("a")).toBe("page-1");
});

it("reads the chat from an agent's actor only", () => {
  expect(chatOfActor("agent:claude:chat-1")).toBe("chat-1");
  for (const actor of ["person", "file-import", "agent:claude", "model:structure:x"]) expect(chatOfActor(actor)).toBeNull();
});

it("lets a page open once in each of a chat's turns", () => {
  const may = pageOpenings();
  expect([may("a", "t1", "p"), may("a", "t1", "p"), may("a", "t1", "q"), may("b", "t1", "p")]).toEqual([true, false, true, true]);
  expect([may("a", "t2", "p"), may("a", "t2", "p")]).toEqual([true, false]);
});

it("knows only the newest request of each chat as current", () => {
  const ask = pageRequests();
  const [first, other] = [ask("a"), ask("b")];
  expect([first(), other()]).toEqual([true, true]);
  const second = ask("a");
  expect([first(), second(), other()]).toEqual([false, true, true]);
});
