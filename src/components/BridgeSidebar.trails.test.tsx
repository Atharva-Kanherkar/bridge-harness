// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrailSummary } from "../protocol/generated/protocol";
import type { Session, Workspace } from "../types";
import { BridgeSidebar, type BridgeSidebarProps, type SidebarTrailGrouping } from "./BridgeSidebar";
import { CHAT_VIEW_KEY, readChatView } from "./sidebarChats";

// The sidebar grouped by trail: offered, chosen, drawn, answered and left.

const HOUR = 3_600_000;
const chat = (id: string, title: string, hoursAgo: number, fields: Partial<Session> = {}): Session => ({
  id, workspaceId: "ws", harness: "codex", label: id, title, model: null, status: "idle",
  startedAt: new Date(Date.now() - hoursAgo * HOUR).toISOString(), endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", restorationMode: "fresh", continuationFidelity: "native", ...fields,
} as Session);
const chats = [
  chat("plan", "Plan the archive", 30),
  chat("build", "Build the archive", 2, { status: "waiting" }),
  chat("docs", "Docs dark mode", 3),
  chat("code", "White code blocks", 1),
  chat("old", "An old question", 24 * 20),
];
const trail = (id: string, title: string, sessionIds: string[], fields: Partial<TrailSummary> = {}): TrailSummary => ({
  id, title, state: "inProgress", stage: 2, harnesses: [], sessionIds, memberCount: sessionIds.length,
  createdAt: new Date(Date.now() - 40 * HOUR).toISOString(), updatedAt: new Date().toISOString(), ...fields,
});
const trails = [trail("t1", "Archive a chat", ["plan", "build"]), trail("t2", "Docs theme", ["docs"])];
const workspaces = [{ id: "ws", title: "harness", branch: "main", status: "ready", dirtyFiles: 0 }] as Workspace[];

const noop = () => {};
let container: HTMLDivElement;
let root: Root;
let grouping: { [Key in keyof SidebarTrailGrouping]: SidebarTrailGrouping[Key] };
const openTrail = vi.fn();
const openSession = vi.fn();

function mount(overrides: Partial<BridgeSidebarProps> = {}) {
  act(() => {
    root.render(<BridgeSidebar
      chats={chats} trails={trails} workspaces={workspaces} trailGrouping={grouping} onOpenTrail={openTrail} accountName="ada"
      onOpenNewChat={noop} onOpenProjects={noop} onOpenApps={noop} onOpenApp={noop} onOpenSettings={noop} onOpenSession={openSession}
      onArrangeChats={noop} {...overrides}
    />);
  });
}
const saveView = (groupBy: string) => localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ groupBy }));
const click = (node: Element | null | undefined) => {
  if (!node) throw new Error("nothing to click");
  act(() => { node.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
};
const search = (text: string) => {
  if (!container.querySelector("input")) click(button("Search"));
  const field = container.querySelector<HTMLInputElement>("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const button = (name: string, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === name || node.textContent?.trim() === name);
const sections = () => [...container.querySelectorAll("[data-trail-section]")].map(node => node.getAttribute("data-trail-section"));
const rows = (scope: ParentNode = container) => [...scope.querySelectorAll("[data-chat-row]")].map(node => node.getAttribute("data-chat-row"));

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } } });
  grouping = { suggestions: [], onOfferDone: vi.fn(), onChoose: vi.fn(), onAnswer: vi.fn(), onArchive: vi.fn(), onUngroup: vi.fn(), onTakeOff: vi.fn(), onAddTo: vi.fn() };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("BridgeSidebar grouped by trail", () => {
  it("is off by default, and the usual list is untouched", () => {
    mount();
    expect(sections()).toEqual([]);
    expect(container.textContent).toContain("Projects");
    expect(grouping.onChoose).not.toHaveBeenCalled();
  });

  it("is chosen in the filter menu, and left the same way", () => {
    mount();
    const choose = (option: string) => {
      // The menu stays open after a choice.
      if (!document.querySelector("[role='menu']")) click(button("Filter and group chats"));
      click([...document.querySelectorAll("[role='menuitem']")].find(node => node.textContent?.startsWith("Group by")));
      click([...document.querySelectorAll("[role='menuitemradio']")].find(node => node.textContent?.trim() === option));
    };
    choose("Trail");
    expect(readChatView().groupBy).toBe("trail");
    expect(grouping.onChoose).toHaveBeenLastCalledWith(true);
    expect(sections()).toEqual(["needsYou", "moving", "loose", "quiet"]);
    choose("Project");
    expect(grouping.onChoose).toHaveBeenLastCalledWith(false);
    expect(grouping.onChoose).toHaveBeenCalledTimes(2);
    expect(sections()).toEqual([]);
  });

  it("is not offered, nor drawn from an old choice, where the host cannot make trails", () => {
    saveView("trail");
    mount({ trailGrouping: undefined });
    expect(sections()).toEqual([]);
    click(button("Filter and group chats"));
    click([...document.querySelectorAll("[role='menuitem']")].find(node => node.textContent?.startsWith("Group by")));
    expect([...document.querySelectorAll("[role='menuitemradio']")].map(node => node.textContent?.trim())).not.toContain("Trail");
  });

  it("opens what needs you, folds what does not, and lists every chat once", () => {
    saveView("trail");
    mount();
    expect(rows(container.querySelector("[data-trail-row='t1']")!)).toEqual(["build", "plan"]);
    expect(rows(container.querySelector("[data-trail-row='t2']")!)).toEqual([]);
    expect(rows()).toEqual(["build", "plan", "code"]);
    click(button("Show the chats of Docs theme"));
    click(button("Quiet"));
    expect(rows()).toEqual(["build", "plan", "docs", "code", "old"]);
    click(button("Hide the chats of Archive a chat"));
    expect(rows()).toEqual(["docs", "code", "old"]);
  });

  it("opening a chat keeps its trail unfolded, and a trail folded by hand stays folded", () => {
    saveView("trail");
    mount();
    const listed = (id: string) => rows(container.querySelector(`[data-trail-row='${id}']`)!);
    click(button("Show the chats of Docs theme"));
    mount({ selection: { kind: "session", sessionId: "docs" } });
    expect(listed("t2")).toEqual(["docs"]);
    mount({ selection: { kind: "session", sessionId: "code" } });
    expect(listed("t2")).toEqual(["docs"]);
    click(button("Hide the chats of Docs theme"));
    click(button("Hide the chats of Archive a chat"));
    mount({ selection: { kind: "session", sessionId: "code" }, chats: chats.map(item => item.id === "build" ? { ...item, status: "idle" } : item) });
    expect([listed("t1"), listed("t2")]).toEqual([[], []]);
    mount({ selection: { kind: "session", sessionId: "docs" } });
    expect(listed("t2")).toEqual(["docs"]);
  });

  it("a pinned chat moves to Pinned, and a search finds a trail's chats by the trail's name", () => {
    saveView("trail");
    mount({ pinnedChatIds: ["build"] });
    expect(rows()).toEqual(["build", "plan", "code"]);
    expect(rows(container.querySelector("[data-sidebar-pinned]")!)).toEqual(["build"]);
    search("docs theme");
    expect(container.querySelector("[data-trail-row='t2']")).not.toBeNull();
    expect(container.querySelector("[data-trail-row='t1']")).toBeNull();
  });

  it("a search shows what it finds, also in a folded trail or section, and forgets its own folds", () => {
    saveView("trail");
    mount({ trails: [...trails, trail("t3", "Forgotten work", ["old"])] });
    expect(rows()).not.toContain("old");
    search("an old question");
    expect(rows()).toEqual(["old"]);
    click(button("Hide the chats of Forgotten work"));
    expect(rows()).toEqual([]);
    search("docs dark");
    expect(rows()).toEqual(["docs"]);
    search("");
    expect(rows()).toEqual(["build", "plan", "code"]);
    search("an old question");
    expect(rows()).toEqual(["old"]);
  });

  it("going to a chat opens the folded section its trail is in, once", () => {
    saveView("trail");
    const more = { trails: [...trails, trail("t3", "Forgotten work", ["old"])] };
    mount(more);
    expect(container.querySelector("[data-trail-row='t3']")).toBeNull();
    mount({ ...more, selection: { kind: "session", sessionId: "old" } });
    expect(rows(container.querySelector("[data-trail-row='t3']")!)).toEqual(["old"]);
    click(button("Quiet"));
    mount({ ...more, selection: { kind: "session", sessionId: "old" } });
    expect(container.querySelector("[data-trail-row='t3']")).toBeNull();
  });

  it("a trail's name opens its page, and its menu archives or ungroups it", () => {
    saveView("trail");
    mount();
    click(container.querySelector("[data-trail-row='t1'] [data-trail-line]")?.closest("button"));
    expect(openTrail).toHaveBeenCalledWith("t1");
    click(button("More for Archive a chat"));
    click([...document.querySelectorAll("[role='menuitem']")].find(node => node.textContent?.includes("Ungroup chats")));
    expect(grouping.onUngroup).toHaveBeenCalledWith("t1");
    click(button("More for Archive a chat"));
    click([...document.querySelectorAll("[role='menuitem']")].find(node => node.textContent?.includes("Archive trail")));
    expect(grouping.onArchive).toHaveBeenCalledWith("t1");
  });

  it("asks about a likely match in one line, and sends the answer", () => {
    saveView("trail");
    grouping.suggestions = [{ sessionId: "code", trailId: "t2", title: "Docs theme" }];
    mount();
    const question = container.querySelector("[data-trail-question]")!;
    expect(question.textContent).toContain("Part of “Docs theme”?");
    click(button("Yes", question));
    click(button("No", question));
    expect(vi.mocked(grouping.onAnswer).mock.calls).toEqual([["code", true], ["code", false]]);
  });

  it("a pinned chat keeps its question, in this view only", () => {
    saveView("trail");
    grouping.suggestions = [{ sessionId: "code", trailId: "t2", title: "Docs theme" }];
    mount({ pinnedChatIds: ["code"] });
    const pinned = container.querySelector("[data-sidebar-pinned]")!;
    expect(rows(pinned)).toEqual(["code"]);
    expect(container.querySelectorAll("[data-trail-question]")).toHaveLength(1);
    click(button("No", pinned.querySelector("[data-trail-question]")!));
    expect(grouping.onAnswer).toHaveBeenCalledWith("code", false);
    act(() => root.unmount());
    root = createRoot(container);
    saveView("project");
    mount({ pinnedChatIds: ["code"] });
    expect(container.querySelector("[data-trail-question]")).toBeNull();
  });

  it("a chat's menu takes it off its trail, or puts it on one", () => {
    saveView("trail");
    mount();
    click(button("Chat actions for Plan the archive"));
    click([...document.querySelectorAll("[role='menuitem']")].find(node => node.textContent?.includes("Take off this trail")));
    expect(grouping.onTakeOff).toHaveBeenCalledWith("t1", "plan");
    click(button("Chat actions for White code blocks"));
    click([...document.querySelectorAll("[role='menuitem']")].find(node => node.textContent?.includes("Add to trail")));
    expect(vi.mocked(grouping.onAddTo).mock.calls[0][0].id).toBe("code");
  });

  it("makes its offer in the usual list only, and taking it turns grouping on", () => {
    grouping.offer = { chats: 5, trails: 2 };
    mount();
    expect(container.querySelector("[data-trail-hint]")?.textContent).toContain("5 of your chats look like 2 pieces of work.");
    click(button("No thanks"));
    expect(grouping.onOfferDone).toHaveBeenCalledTimes(1);
    expect(grouping.onChoose).not.toHaveBeenCalled();
    click(button("Group them"));
    expect(grouping.onChoose).toHaveBeenCalledWith(true);
    expect(container.querySelector("[data-trail-hint]")).toBeNull();
  });
});
