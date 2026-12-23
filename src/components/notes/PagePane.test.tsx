// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { mockCreatePage, mockDeleteNote, mockListNotes, mockMarkShared, mockNotesAgentWrite, mockReadPage, resetMockNotes } from "../../notesMock";
import { PagePane, type PagePaneProps } from "./PagePane";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } } });
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 0, 0);
  resetMockNotes();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const settle = async (ms = 0) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };
const until = async (done: () => boolean) => { for (let tries = 0; tries < 100 && !done(); tries += 1) await settle(20); };
const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === label);
const click = async (label: string) => {
  const target = button(label);
  if (!target) throw new Error(`no ${label}`);
  await act(async () => { target.click(); });
};
const words = () => (host.querySelector(".note-editor") as (HTMLElement & { editor: Editor }) | null)?.editor.getMarkdown() ?? "";

async function show(overrides: Partial<PagePaneProps> = {}) {
  const given: PagePaneProps = {
    pageId: null, visible: true, adapters: [], workspaces: [], sessions: [], chatTitle: () => "Explain caching",
    blockFix: { available: () => false, send: async () => "" },
    onShowPage: vi.fn(), onOpenInNotes: vi.fn(), onOpenChat: vi.fn(), onError: vi.fn(), ...overrides,
  };
  await act(async () => { root.render(<PagePane {...given} />); });
  await settle();
  return given;
}

it("says what will open here before the chat has a page", async () => {
  await show();
  expect(host.textContent).toContain("No page yet");
});

it("shows the page and leaves its properties, passes and tasks to Notes", async () => {
  const note = mockNotesAgentWrite(null, "# How caching works\n\nFirst part.\n");
  const given = await show({ pageId: note.id });
  await until(() => words().includes("First part."));
  expect(words()).toContain("First part.");
  for (const label of ["Properties", "Structure", "Turn into tasks", "Start a chat"]) expect(button(label), label).toBeUndefined();
  await click("Open in Notes");
  expect(given.onOpenInNotes).toHaveBeenCalledWith(note.id);
});

it("follows the chat's later edits, and reads nothing while hidden", async () => {
  const note = mockNotesAgentWrite(null, "First part.\n");
  await show({ pageId: note.id });
  await until(() => words().includes("First part."));
  await act(async () => { mockNotesAgentWrite(note.id, "Second part.\n"); });
  await until(() => words().includes("Second part."));
  expect(words()).toContain("Second part.");

  await show({ pageId: note.id, visible: false });
  const read = vi.spyOn(bridgeApi, "readNotePage");
  await act(async () => { mockNotesAgentWrite(note.id, "Third part.\n"); });
  await settle(120);
  expect(read).not.toHaveBeenCalled();
  await show({ pageId: note.id });
  await until(() => words().includes("Third part."));
  expect(words()).toContain("Third part.");
});

it("says so when the page is deleted", async () => {
  const note = mockNotesAgentWrite(null, "First part.\n");
  await show({ pageId: note.id });
  await until(() => words().includes("First part."));
  await act(async () => { mockDeleteNote(note.id); });
  await until(() => host.textContent!.includes("This page is gone"));
  expect(host.querySelector("[role='alert']")?.textContent).toContain("This page is gone");
});

it("offers another try when the page did not open", async () => {
  const note = mockNotesAgentWrite(null, "First part.\n");
  const read = vi.spyOn(bridgeApi, "readNotePage").mockRejectedValueOnce(new Error("database is locked"));
  await show({ pageId: note.id });
  expect(host.textContent).toContain("This page didn't open");
  await click("Try again");
  await until(() => words().includes("First part."));
  expect(words()).toContain("First part.");
  expect(read).toHaveBeenCalledTimes(2);
});

it("runs an own page's block and pauses a shared copy's until Run", async () => {
  const block = "```html\n<p>a block</p>\n```\n";
  mockCreatePage({ title: "Mine", content: "x" });
  const own = mockCreatePage({ title: "Own", content: block });
  await show({ pageId: own.id });
  await until(() => !!host.querySelector("[data-interactive-block]"));
  expect(host.querySelector("[data-interactive-block]")?.getAttribute("data-paused")).toBeNull();

  const copy = mockCreatePage({ title: "Theirs", content: block.replace("a block", "their block") });
  mockMarkShared(copy.id);
  await show({ pageId: copy.id });
  await until(() => host.querySelector("[data-paused]") !== null);
  expect(host.querySelector("[data-paused]")?.getAttribute("data-paused")).toBe("outside");
  expect(host.textContent).toContain("A shared page.");
});

const typeAndEnter = async (text: string) => {
  const editor = (host.querySelector(".note-editor") as HTMLElement & { editor: Editor }).editor;
  await act(async () => { editor.chain().focus("end").insertContent({ type: "paragraph" }).run(); });
  await act(async () => { editor.commands.insertContent(text); });
  await settle();
  await act(async () => { editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
};
const titled = (title: string) => mockListNotes().notes.filter(note => note.title === title);

it("makes and links a page from / and from a [[ title", async () => {
  const note = mockNotesAgentWrite(null, "First part.\n");
  await show({ pageId: note.id });
  await until(() => words().includes("First part."));
  await typeAndEnter("/page");
  await until(() => words().includes("<page url="));
  const child = mockListNotes().notes.find(page => page.parentId === note.id);
  expect(child).toBeDefined();
  expect(words()).toContain(`<page url="bridge://p/${child!.id}">`);

  await typeAndEnter("[[Cache keys");
  await until(() => titled("Cache keys").length > 0);
  expect(words()).toContain("[[Cache keys]]");
  expect(titled("Cache keys")).toHaveLength(1);
  expect(mockReadPage(titled("Cache keys")[0].id).note.parentId).toBeNull();
});

it("stops being the active page while hidden, and keeps what was typed", async () => {
  const active = vi.spyOn(bridgeApi, "setActivePage");
  const note = mockNotesAgentWrite(null, "First part.\n");
  await show({ pageId: note.id });
  await until(() => words().includes("First part."));
  expect(active).toHaveBeenLastCalledWith({ pageId: note.id });
  await act(async () => { (host.querySelector(".note-editor") as HTMLElement & { editor: Editor }).editor.chain().insertContentAt(1, "Typed. ").run(); });
  await show({ pageId: note.id, visible: false });
  expect(active).toHaveBeenLastCalledWith({ pageId: null });
  await show({ pageId: note.id });
  expect(active).toHaveBeenLastCalledWith({ pageId: note.id });
  expect(words()).toContain("Typed. First part.");
});

it.each([["locked", true], ["removed", false]])("keeps a copy %s when a save from before its access ended finishes late", async (_, kept) => {
  let end: () => void = () => undefined;
  const copy = mockCreatePage({ title: "Theirs", content: "Their plan.\n" });
  vi.spyOn(bridgeApi, "onArtifactsChanged").mockImplementation(async handler => {
    end = () => handler({ artifactId: "art_1", pageId: copy.id, reason: "access_revoked" });
    return () => {};
  });
  let revoked = false;
  mockMarkShared(copy.id, () => ({ artifactId: "art_1", pinned: false, revoked }));
  await show({ pageId: copy.id });
  await until(() => words().includes("Their plan."));

  let answer: () => void = () => undefined;
  const read = vi.spyOn(bridgeApi, "readNotePage").mockImplementationOnce(async id => {
    const before = mockReadPage(id);
    return new Promise(resolve => { answer = () => resolve(before); });
  });
  const editor = (host.querySelector(".note-editor") as HTMLElement & { editor: Editor }).editor;
  await act(async () => { editor.chain().insertContentAt(1, "Mine. ").run(); });
  await until(() => read.mock.calls.length > 0);
  expect(read).toHaveBeenCalled();
  if (kept) revoked = true; else mockDeleteNote(copy.id);
  await act(async () => { end(); });
  await until(() => host.querySelector("[role='alert']") !== null);
  await act(async () => { answer(); });
  await settle(120);
  expect(host.querySelector(".note-editor")).toBeNull();
  expect(host.textContent).not.toContain("Their plan.");
  expect(host.querySelector("[role='alert']")?.textContent).toContain(kept ? "Your access to this page ended" : "its copy on this Mac was removed");
});

it.each([[true, true], [true, false], [false, true], [false, false]])("takes a copy off the screen when its access ends (visible %s, copy kept %s)", async (visible, kept) => {
  let end: (pageId: string) => void = () => undefined;
  vi.spyOn(bridgeApi, "onArtifactsChanged").mockImplementation(async handler => {
    end = pageId => handler({ artifactId: "art_1", pageId, reason: "access_revoked" });
    return () => {};
  });
  const copy = mockCreatePage({ title: "Theirs", content: "Their plan.\n" });
  let revoked = false;
  mockMarkShared(copy.id, () => ({ artifactId: "art_1", pinned: false, revoked }));
  await show({ pageId: copy.id });
  await until(() => words().includes("Their plan."));
  await act(async () => { end("another-page"); });
  expect(words()).toContain("Their plan.");

  await show({ pageId: copy.id, visible });
  // A read that left before access ended comes back with the old words.
  let answer: () => void = () => undefined;
  if (visible) {
    const before = await bridgeApi.readNotePage(copy.id);
    vi.spyOn(bridgeApi, "readNotePage").mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve(before); }));
    await act(async () => { mockNotesAgentWrite(null, "Something else.\n"); });
    await settle(120);
  }
  if (kept) revoked = true; else mockDeleteNote(copy.id);
  await act(async () => { end(copy.id); });
  expect(host.textContent).not.toContain("Their plan.");
  await act(async () => { answer(); });
  await settle(120);
  expect(host.textContent).not.toContain("Their plan.");

  await show({ pageId: copy.id });
  await until(() => host.querySelector("[role='alert']") !== null);
  expect(host.querySelector("[role='alert']")?.textContent).toContain(kept ? "Your access to this page ended" : "Your access to it ended, so its copy on this Mac was removed.");
  expect(host.querySelector(".note-editor")).toBeNull();
});
