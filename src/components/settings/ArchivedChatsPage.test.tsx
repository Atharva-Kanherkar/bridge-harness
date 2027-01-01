// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { ArchivedChatsPage } from "./ArchivedChatsPage";
import { mockResetTerminals, mockSeedTerminal } from "../../terminal/mock";
import { terminalHistoryChanged } from "../../terminal/history";
import { MotionGlobalConfig } from "framer-motion";
import { asWireKind } from "../../transcript/wire";
import type { AgentEvent } from "../../types";

const draws = vi.hoisted(() => ({ rows: 0, transcript: 0 }));
vi.mock("@/components/ui/list-row", async importActual => {
  const actual = await importActual<typeof import("@/components/ui/list-row")>();
  return { ...actual, ListRow: (props: Parameters<typeof actual.ListRow>[0]) => { draws.rows += 1; return actual.ListRow(props); } };
});
vi.mock("../AgentConversation", async importActual => {
  const actual = await importActual<typeof import("../AgentConversation")>();
  return { ...actual, AgentConversation: (props: React.ComponentProps<typeof actual.AgentConversation>) => { draws.transcript += 1; return <actual.AgentConversation {...props} />; } };
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  MotionGlobalConfig.skipAnimations = true;
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); MotionGlobalConfig.skipAnimations = false; });
const openTab = (name: string) => act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent?.startsWith(name))!.click(); });
const search = (text: string) => act(async () => {
  const field = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const archived = { id: "old", title: "Original work", harness: "codex", workspaceTitle: "Project", archivedAt: "2026-09-09T00:00:00Z" };
it("shows archived chats and unarchives only through the visibility API", async () => {
  vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [archived], hasMore: false });
  const restore = vi.spyOn(bridgeApi, "unarchiveChat").mockResolvedValue();
  const start = vi.spyOn(bridgeApi, "startChat");
  await act(async () => { root.render(<ArchivedChatsPage />); });
  expect(host.textContent).toContain("Original work");
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Unarchive Original work"]')!.click(); });
  expect(restore).toHaveBeenCalledWith("old");
  expect(start).not.toHaveBeenCalled();
  expect(host.textContent).toContain("checkout was not restored");
});
it("keeps a failed unarchive visible and reports the error", async () => {
  vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [archived], hasMore: false });
  vi.spyOn(bridgeApi, "unarchiveChat").mockRejectedValue(new Error("Database unavailable"));
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Unarchive Original work"]')!.click(); });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Database unavailable");
  expect(host.textContent).toContain("Original work");
  expect(host.textContent).not.toContain("returned to chat history");
});
it("reads content without starting a model", async () => {
  vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [archived], hasMore: false });
  const replay = vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([]);
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Original work"))!.click(); });
  expect(replay).toHaveBeenCalledWith("old", 0, 200);
  expect(host.textContent).toContain("Read-only transcript");
});

const event = (id: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId: "old", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: `i-${id}`,
  role: null, status: "completed", title: null, text: null, data: {}, providerMeta: {},
  createdAt: "2026-09-09T00:00:00Z", ...overrides,
});
const openRoot = async () => {
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Original work"))!.click(); });
};
const listRoots = () => vi.spyOn(bridgeApi, "listArchivedChats").mockImplementation(async (_query, _offset, root) => ({ chats: root ? [] : [archived], hasMore: false }));

it("renders a non-message history page through the shared transcript with disabled approvals", async () => {
  listRoots();
  vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([
    event(1, "reasoning.completed", { text: "Historical reasoning survives" }),
    event(2, "command.completed", { title: "git status", data: { command: "git status", exitCode: 0 }, text: "Stored tool output" }),
    event(3, "file_change.completed", { title: "archive.ts", data: { path: "src/archive.ts", patch: "@@ -1 +1 @@\n-before\n+archiveFixed", additions: 1, deletions: 1 } }),
    event(4, "error", { text: "Saved execution failed", status: "failed" }),
    event(5, "approval.requested", { title: "Historical approval", status: "pending", data: { command: "bun test" } }),
    event(6, "delegation.spawned", { title: "Archived worker", text: "Saved delegation objective", data: { childSessionId: "child" } }),
    event(7, "permission.requested", { title: "Historical permission", status: "pending", data: { actions: [{ decision: "accept", label: "Allow tool" }] } }),
    event(8, "question.requested", { title: "Historical question", status: "pending", data: { questions: [{ id: "q", question: "Saved choice", options: ["A", "B"] }] } }),
    event(9, "approval.requested", { title: "Prompt guidance", status: "pending", data: { approvalType: "prompt_mutation", target: "worker:implementation", beforeText: "Before", afterText: "After" } }),
  ]);
  const resolve = vi.spyOn(bridgeApi, "resolveApproval");
  await openRoot();
  expect(host.textContent).toContain("Historical approval");
  expect(host.textContent).toContain("Saved execution failed");
  const activity = host.querySelector<HTMLButtonElement>("[data-activity-group] > button")!;
  expect(activity.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { activity.click(); });
  expect(host.textContent).toContain("archiveFixed");
  expect(host.textContent).toContain("Archived worker");
  const thinking = host.querySelector<HTMLElement>('[data-thinking="completed"] summary');
  expect(thinking).not.toBeNull();
  await act(async () => { thinking!.click(); });
  expect(host.textContent).toContain("Historical reasoning survives");
  const allow = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Allow once"))!;
  expect(allow.matches(":disabled")).toBe(true);
  const interactions = host.querySelectorAll('fieldset[aria-label="Historical interaction, read-only"]');
  expect(interactions).toHaveLength(4);
  expect([...interactions].flatMap(item => [...item.querySelectorAll("button,input")]).every(control => control.matches(":disabled"))).toBe(true);
  await act(async () => { allow.click(); });
  expect(resolve).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Design preview");
});

it("reads descendants under their root and only unarchives that root explicitly", async () => {
  const child = { ...archived, id: "child", title: "Worker trace" };
  const list = vi.spyOn(bridgeApi, "listArchivedChats").mockImplementation(async (_query, _offset, root) => ({ chats: root ? [child] : [archived], hasMore: false }));
  const replay = vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([event(1, "message.completed", { role: "assistant", text: "Saved content" })]);
  const restore = vi.spyOn(bridgeApi, "unarchiveChat").mockResolvedValue();
  const start = vi.spyOn(bridgeApi, "startChat");
  await openRoot();
  expect(list).toHaveBeenCalledWith("", 0, "old");
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Read Worker trace"]')!.click(); });
  expect(replay).toHaveBeenLastCalledWith("child", 0, 200);
  expect(restore).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Unarchive root chat")!.click(); });
  expect(restore).toHaveBeenCalledWith("old");
});

it("keeps preceding events when loading a tool completion from the next history page", async () => {
  listRoots();
  const page = Array.from({ length: 200 }, (_, i) => event(i + 1, "session.status", { status: "idle" }));
  page[0] = event(1, "message.completed", { role: "user", text: "First page request" });
  page[199] = event(200, "command.started", { itemId: "spanning", title: "echo span", status: "inProgress", data: { command: "echo span" } });
  const replay = vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValueOnce(page).mockResolvedValueOnce([
    event(201, "command.completed", { itemId: "spanning", title: "echo span", data: { command: "echo span", exitCode: 0 }, text: "Completed across pages" }),
  ]);
  await openRoot();
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Load more history"))!.click(); });
  expect(replay).toHaveBeenLastCalledWith("old", 200, 200);
  expect(host.textContent).toContain("First page request");
  expect(host.querySelectorAll("[data-activity-group]")).toHaveLength(1);
  const activity = host.querySelector<HTMLButtonElement>("[data-activity-group] > button")!;
  expect(activity.textContent).toContain("1 step");
  expect(activity.textContent).not.toContain("Working");
  await act(async () => { activity.click(); });
  expect(activity.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).not.toContain("Load more history");
});

it("explains a metadata-only history page instead of rendering a blank body", async () => {
  listRoots();
  vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([event(1, "session.status", { status: "idle" })]);
  await openRoot();
  expect(host.textContent).toContain("No displayable transcript content");
});

const archivedProject = { id: "ws-1", title: "harness", path: "/Users/me/Documents/code/harness", archivedAt: "2026-11-30T00:00:00Z", chats: 3 };
it("lists archived projects and restores one with its chats", async () => {
  vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [archived], hasMore: false });
  const list = vi.spyOn(bridgeApi, "listArchivedProjects")
    .mockResolvedValueOnce({ projects: [archivedProject] })
    .mockResolvedValue({ projects: [] });
  const restore = vi.spyOn(bridgeApi, "unarchiveProject").mockResolvedValue({ restoredChats: 3 });
  const start = vi.spyOn(bridgeApi, "startChat");
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await openTab("Projects");
  expect(host.textContent).toContain("harness");
  expect(host.textContent).toContain("3 chats");
  expect(host.textContent).toContain("…/Documents/code/harness");

  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Restore project harness"]')!.click(); });

  expect(restore).toHaveBeenCalledWith("ws-1");
  expect(start).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("harness is back with 3 chats. Worktrees were not restored.");
  expect(list).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[aria-label="Restore project harness"]')).toBeNull();
});
it("says so when no project is archived, and filters projects by the search", async () => {
  vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [], hasMore: false });
  vi.spyOn(bridgeApi, "listArchivedProjects").mockResolvedValue({ projects: [] });
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await openTab("Projects");
  expect(host.querySelector('[aria-label^="Restore project"]')).toBeNull();
  expect(host.textContent).toContain("No archived projects.");

  vi.spyOn(bridgeApi, "listArchivedProjects").mockResolvedValue({ projects: [archivedProject, { ...archivedProject, id: "ws-2", title: "landing" }] });
  act(() => root.unmount());
  root = createRoot(host);
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await openTab("Projects");
  await search("land");
  expect(host.querySelector('[aria-label="Restore project landing"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="Restore project harness"]')).toBeNull();
});
it("keeps a project listed and reports the error when its restore fails", async () => {
  vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [], hasMore: false });
  vi.spyOn(bridgeApi, "listArchivedProjects").mockResolvedValue({ projects: [archivedProject] });
  vi.spyOn(bridgeApi, "unarchiveProject").mockRejectedValue(new Error("Database unavailable"));
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await openTab("Projects");
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Restore project harness"]')!.click(); });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Database unavailable");
  expect(host.querySelector('[aria-label="Restore project harness"]')).toBeTruthy();
});

// A chat chosen from chat search opens here by its ID, even when it sits past
// the list's first page, with a way back to that search.
const launchNotes = { id: "launch", title: "Launch notes" };
it("opens straight on a chosen chat by ID, without listing, restoring or starting anything", async () => {
  const list = vi.spyOn(bridgeApi, "listArchivedChats").mockImplementation(async (_query, _offset, root) => ({ chats: root ? [] : [archived], hasMore: true }));
  vi.spyOn(bridgeApi, "listArchivedProjects").mockResolvedValue({ projects: [] });
  const replay = vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([event(1, "message.completed", { sessionId: "launch", role: "assistant", text: "Add a rollback owner to the release plan." })]);
  const restore = vi.spyOn(bridgeApi, "unarchiveChat");
  const start = vi.spyOn(bridgeApi, "startChat");
  const onBack = vi.fn();
  await act(async () => { root.render(<ArchivedChatsPage initialRead={launchNotes} backLabel="Back to “rollback”" onBack={onBack} />); });
  expect(replay).toHaveBeenCalledWith("launch", 0, 200);
  expect(list).toHaveBeenCalledWith("", 0, "launch");
  expect(list.mock.calls.every(call => call[2] === "launch"), "the list is never paged for the chosen chat").toBe(true);
  expect(host.textContent).toContain("Archived under Launch notes");
  expect(host.textContent).toContain("Add a rollback owner to the release plan.");
  expect(host.textContent).not.toContain("All archived chats");
  const back = [...host.querySelectorAll("button")].find(button => button.textContent === "Back to “rollback”")!;
  expect(back).toBeTruthy();
  await act(async () => { back.click(); });
  expect(onBack).toHaveBeenCalledTimes(1);
  expect(restore).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("keeps the way back when the chosen chat can no longer be read", async () => {
  vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [], hasMore: false });
  vi.spyOn(bridgeApi, "listArchivedProjects").mockResolvedValue({ projects: [] });
  vi.spyOn(bridgeApi, "replaySessionEvents").mockRejectedValue(new Error("That chat was deleted."));
  const onBack = vi.fn();
  await act(async () => { root.render(<ArchivedChatsPage initialRead={launchNotes} backLabel="Back to “rollback”" onBack={onBack} />); });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("That chat was deleted.");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Retry");
  const back = [...host.querySelectorAll("button")].find(button => button.textContent === "Back to “rollback”")!;
  await act(async () => { back.click(); });
  expect(onBack).toHaveBeenCalledTimes(1);
});

it("returns to the archive list, not the search, after the chosen chat is unarchived", async () => {
  vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [archived], hasMore: false });
  vi.spyOn(bridgeApi, "listArchivedProjects").mockResolvedValue({ projects: [] });
  vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([]);
  const restore = vi.spyOn(bridgeApi, "unarchiveChat").mockResolvedValue();
  await act(async () => { root.render(<ArchivedChatsPage initialRead={launchNotes} backLabel="Back to “rollback”" onBack={() => undefined} />); });
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Unarchive")!.click(); });
  expect(restore).toHaveBeenCalledWith("launch");
  expect(host.textContent).toContain("\"Launch notes\" returned to chat history");
  expect(host.textContent).toContain("Original work");
});

// The archive can hold thousands of chats, so it draws a few and asks for more
// when its end comes near.
let nearEnd: (() => void) | undefined;
class Viewport {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    nearEnd = () => this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  unobserve() { nearEnd = undefined; }
  disconnect() { nearEnd = undefined; }
}
const scrollToEnd = () => act(async () => { nearEnd?.(); });
const rows = () => host.querySelectorAll('[aria-label^="Unarchive Chat"]').length;
const many = (count: number) => Array.from({ length: count }, (_, i) => ({ ...archived, id: `c${i}`, title: `Chat ${i}` }));
/** The host's own paging: 50 rows from `offset`. */
const host50 = (all: () => typeof archived[]) => vi.spyOn(bridgeApi, "listArchivedChats").mockImplementation(async (query = "", offset = 0, root = null) => {
  const found = root ? [] : all().filter(chat => chat.title.includes(query));
  return { chats: found.slice(offset, offset + 50), hasMore: found.length > offset + 50 };
});

it("draws 25 chats, then more as the end comes near, reading a page only when it needs one", async () => {
  vi.stubGlobal("IntersectionObserver", Viewport);
  const list = host50(() => many(60));
  await act(async () => { root.render(<ArchivedChatsPage />); });
  expect(rows()).toBe(25);
  expect(host.querySelector('[role="tab"]')!.textContent).toBe("Chats50+");
  await scrollToEnd();
  expect(rows()).toBe(50);
  expect(list).toHaveBeenCalledTimes(1);
  await scrollToEnd();
  expect(list).toHaveBeenLastCalledWith("", 50);
  expect(rows()).toBe(60);
  expect(host.querySelector('[role="tab"]')!.textContent).toBe("Chats60");
  expect(host.querySelector("[data-reveal-more]")).toBeNull();
});

it("shows no chat twice when one is archived between two pages", async () => {
  vi.stubGlobal("IntersectionObserver", Viewport);
  let all = many(60);
  host50(() => all);
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await scrollToEnd();
  all = [{ ...archived, id: "new", title: "Chat new" }, ...all];
  await scrollToEnd();
  expect(rows()).toBe(60);
  expect(host.querySelectorAll('[aria-label="Unarchive Chat 49"]')).toHaveLength(1);
});

it("keeps the rows and offers Retry when a later page fails", async () => {
  vi.stubGlobal("IntersectionObserver", Viewport);
  const list = host50(() => many(60));
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await scrollToEnd();
  list.mockRejectedValueOnce(new Error("Database unavailable"));
  await scrollToEnd();
  expect(rows()).toBe(50);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Database unavailable");
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === "Retry")!.click(); });
  expect(rows()).toBe(60);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("starts a search from the first rows", async () => {
  vi.stubGlobal("IntersectionObserver", Viewport);
  const list = host50(() => many(60));
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await scrollToEnd();
  await scrollToEnd();
  await search("Chat");
  expect(list).toHaveBeenLastCalledWith("Chat", 0);
  expect(rows()).toBe(25);
  await search("nothing");
  expect(host.textContent).toContain("No archived chats match your search.");
});

it("keeps as many rows after an unarchive, and shows a chat that surfaces with it", async () => {
  vi.stubGlobal("IntersectionObserver", Viewport);
  let all = many(70);
  host50(() => all);
  vi.spyOn(bridgeApi, "unarchiveChat").mockImplementation(async () => { all = [{ ...archived, id: "child", title: "Chat child" }, ...all.filter(chat => chat.id !== "c3")]; });
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await scrollToEnd();
  await scrollToEnd();
  expect(rows()).toBe(70);
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Unarchive Chat 3"]')!.click(); });
  expect(rows()).toBe(70);
  expect(host.querySelector('[aria-label="Unarchive Chat 3"]')).toBeNull();
  expect(host.querySelector('[aria-label="Unarchive Chat child"]')).toBeTruthy();
});

it("opens a chat at its top and goes back to the same place in the list", async () => {
  listRoots();
  vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([]);
  host.style.overflowY = "auto";
  await act(async () => { root.render(<ArchivedChatsPage />); });
  host.scrollTop = 640;
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === "Original work")!.click(); });
  expect(host.scrollTop).toBe(0);
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent?.includes("All archived chats"))!.click(); });
  expect(host.scrollTop).toBe(640);
});

it("redraws neither the list nor the reader when a terminal's history changes", async () => {
  mockResetTerminals();
  const close = (terminalId: string) => mockSeedTerminal({
    workspaceId: "w", terminalId, generation: terminalId, title: "Shell", cwd: "/repo", agentId: null, status: "closed",
    rows: 24, cols: 80, createdAt: "2026-12-01T00:00:00Z", closedAt: "2026-12-02T00:00:00Z", exitCode: null, historyTruncated: false,
  });
  const terminalsTab = () => [...host.querySelectorAll('[role="tab"]')].find(tab => tab.textContent?.startsWith("Terminals"))?.textContent;
  const change = () => act(async () => { terminalHistoryChanged(); await new Promise(resolve => setTimeout(resolve, 0)); });
  listRoots();
  vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([event(1, "message.completed", { role: "assistant", text: "Saved content" })]);
  const read = vi.spyOn(bridgeApi, "listTerminalHistory");
  close("one");
  await act(async () => { root.render(<ArchivedChatsPage />); });
  await change();
  expect(terminalsTab()).toBe("Terminals1");

  close("two");
  const rowsDrawn = draws.rows;
  await change();
  expect(terminalsTab()).toBe("Terminals2");
  expect(draws.rows).toBe(rowsDrawn);

  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === "Original work")!.click(); });
  expect(host.textContent).toContain("Saved content");
  const [reads, transcripts] = [read.mock.calls.length, draws.transcript];
  await change();
  expect(read).toHaveBeenCalledTimes(reads);
  expect(draws.transcript).toBe(transcripts);
  mockResetTerminals();
});
