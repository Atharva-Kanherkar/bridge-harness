// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session, Workspace } from "../types";
import { ComposerDrafts, EMPTY_DRAFT, NEW_CHAT_DRAFT } from "../composerDrafts";
import { BridgeSidebar, type BridgeSidebarProps } from "./BridgeSidebar";

const session = (id: string, overrides: Partial<Session> = {}): Session => ({
  id, workspaceId: null, harness: "codex", label: id, title: id, status: "working", startedAt: "2026-08-18T10:00:00Z",
  endedAt: null, contextPercent: null, usagePercent: null, metricSource: "reported", restorationMode: "fresh", continuationFidelity: "native",
  ...overrides,
} as Session);

const noop = () => {};
let container: HTMLDivElement;
let root: Root;

function show(overrides: Partial<BridgeSidebarProps> = {}) {
  act(() => root.render(<BridgeSidebar
    chats={[session("one"), session("two")]}
    workspaces={[{ id: "w", title: "harness", branch: "main", status: "ready", dirtyFiles: 0 } as Workspace]}
    accountName="someone"
    onOpenNewChat={noop} onOpenProjects={noop} onOpenApps={noop} onOpenApp={noop} onOpenSettings={noop} onOpenSession={noop}
    {...overrides}
  />));
}

const row = (id: string) => container.querySelector(`[data-chat-row="${id}"]`)!;
const newChatRow = () => container.querySelector("[data-sidebar-new-chat-draft]");

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: noop, removeItem: noop });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("a chat with an unsent draft", () => {
  it("is marked, and the others are not", () => {
    show({ draftIds: new Set(["one"]) });
    expect(row("one").querySelector("[data-sidebar-draft]")?.textContent).toBe("Unsent draft: ");
    expect(row("two").querySelector("[data-sidebar-draft]")).toBeNull();
  });

  it("keeps its status and unread mark", () => {
    show({ draftIds: new Set(["one"]), unread: { one: "finished" } });
    expect(row("one").textContent).toContain("Unread: ");
    expect(row("one").textContent).toContain("working");
  });

  it("is not marked while it is open", () => {
    show({ draftIds: new Set(["one"]), selection: { kind: "session", sessionId: "one" } });
    expect(row("one").querySelector("[data-sidebar-draft]")).toBeNull();
  });
});

describe("an unsent new chat", () => {
  it("shows its first words, follows them, and opens on click", () => {
    const drafts = new ComposerDrafts();
    drafts.put(NEW_CHAT_DRAFT, { text: "  Plan the\n\nrelease ", attachments: [] });
    const onOpen = vi.fn();
    show({ newChatDraft: { drafts, onOpen, onDiscard: noop } });
    expect(newChatRow()?.textContent).toContain("Plan the release");
    act(() => drafts.put(NEW_CHAT_DRAFT, { text: "Something else", attachments: [] }));
    expect(newChatRow()?.textContent).toContain("Something else");
    act(() => newChatRow()!.querySelector("button")!.click());
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("counts images when there are no words", () => {
    const drafts = new ComposerDrafts();
    const image = (id: string) => ({ id, mediaType: "image/png", dataUri: "data:image/png;base64,eA==" });
    drafts.put(NEW_CHAT_DRAFT, { text: "", attachments: [image("1")] });
    show({ newChatDraft: { drafts, onOpen: noop, onDiscard: noop } });
    expect(newChatRow()?.textContent).toContain("1 image");
    act(() => drafts.put(NEW_CHAT_DRAFT, { text: "", attachments: [image("1"), image("2")] }));
    expect(newChatRow()?.textContent).toContain("2 images");
  });

  it("can be discarded without opening it", () => {
    const drafts = new ComposerDrafts();
    drafts.put(NEW_CHAT_DRAFT, { text: "x", attachments: [] });
    const onOpen = vi.fn();
    const onDiscard = vi.fn(() => drafts.put(NEW_CHAT_DRAFT, EMPTY_DRAFT));
    show({ newChatDraft: { drafts, onOpen, onDiscard } });
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Discard draft"]')!.click());
    expect(onDiscard).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("has no row without a draft", () => {
    show();
    expect(newChatRow()).toBeNull();
  });
});
