// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { mockCreateDatabase, mockCreatePage, mockDeleteNote, mockListNotes, mockNotesAgentWrite, mockReadPage, mockUpdateNote, resetMockNotes, setMockNotesPassDelay } from "../notesMock";
import type { AdapterDescriptor, Session, Workspace } from "../types";
import type { Editor } from "@tiptap/core";
import { NotesScreen, type NotesScreenProps } from "./NotesScreen";
import { SHARED_SYNC_MS } from "./notes/SharedPages";
import { mockPinOthers, mockPublishArtifact, mockRevokeShared, mockSharedOffline, resetArtifactsMock } from "../artifactsMock";
import { chooseMenuItem, menuItems, openMenuItem } from "@/testing/controls";
import { chooseOption } from "@/testing/select";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
  });
  resetMockNotes();
  setMockNotesPassDelay(5);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const adapter = (id: string, available = true) => ({ id, label: id, available, authState: "authenticated", capabilities: [], models: [{ id: `${id}-model`, label: id }], defaultModel: `${id}-model` }) as unknown as AdapterDescriptor;
const ADAPTERS = [adapter("codex"), adapter("claude"), adapter("cursor")];
const WORKSPACES = [
  { id: "demo-1", title: "Bridge", status: "ready", dirtyFiles: 0 },
  { id: "demo-2", title: "Landing site", status: "ready", dirtyFiles: 0 },
] as unknown as Workspace[];
const SESSIONS = [{ id: "session-1w", title: "Research sync engines", label: "chat", harness: "claude" }] as unknown as Session[];

function props(overrides: Partial<NotesScreenProps> = {}): NotesScreenProps {
  return {
    adapters: ADAPTERS, workspaces: WORKSPACES, sessions: SESSIONS, defaultHarness: "claude", pollMs: 20,
    onStartChat: vi.fn(async () => "session-new"), onOpenChat: vi.fn(), onError: vi.fn(),
    ...overrides,
  };
}

async function render(overrides: Partial<NotesScreenProps> = {}) {
  const given = props(overrides);
  await act(async () => { root.render(<NotesScreen {...given} />); });
  await settle();
  return given;
}
const settle = async (ms = 0) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };

const buttons = (scope: ParentNode = host) => [...scope.querySelectorAll("button")];
const button = (label: string, scope: ParentNode = host) => buttons(scope).find(node => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
const click = async (node: Element | undefined) => {
  if (!node) throw new Error("nothing to click");
  await act(async () => { node.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
};
const field = <T extends HTMLElement>(label: string) => host.querySelector<T>(`[aria-label="${label}"]`)!;
const typeInto = async (node: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value")!.set!;
  await act(async () => { setter.call(node, value); node.dispatchEvent(new Event("input", { bubbles: true })); });
};
const press = async (node: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
  let prevented = false;
  await act(async () => { prevented = !node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
  return prevented;
};
const blur = async (node: HTMLElement) => { await act(async () => { node.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); await settle(); };
const rowTitles = () => [...host.querySelectorAll("ul[aria-label='Notes'] li button")].map(node => node.textContent ?? "");
const openNote = async (title: string) => click(buttons(host.querySelector("ul[aria-label='Notes']")!).find(node => node.textContent?.startsWith(title)));
/** The page editor. */
const editor = () => (host.querySelector(".note-editor") as HTMLElement & { editor: Editor }).editor;
/** Your words as the editor shows them, in its Markdown. */
const shown = () => editor().getMarkdown().replace(/\s+$/, "");
/** Replace Your words with `markdown`, as if typed. */
const write = async (markdown: string) => { await act(async () => { editor().commands.setContent(markdown, { contentType: "markdown" }); }); };
/** Leave the editor: what was typed goes to the draft, which saves. */
const leave = async () => { await act(async () => { editor().view.dom.dispatchEvent(new FocusEvent("blur")); }); await settle(); };
const optionLabels = (list: Element) => [...list.querySelectorAll("[role='option'] [data-option-label]")].map(node => node.textContent);
const selectedLabel = (list: Element) => list.querySelector("[role='option'][aria-selected='true'] [data-option-label]")?.textContent;
const pick = async (list: Element, label: string) => click([...list.querySelectorAll("[role='option']")].find(node => node.querySelector("[data-option-label]")?.textContent === label));
/** Where the toolbar's trail ends: the open page. */
const crumb = () => host.querySelector("header nav[aria-label='Breadcrumb'] [aria-current='page']")?.textContent;
/** A page property: open its menu and hand back the listbox. */
const property = async (label: string) => {
  if (!host.querySelector("article dl")) await click(button("Properties"));
  await click(button(label, host.querySelector("article dl")!));
  return host.querySelector(`[aria-label='${label} choices'] [role='listbox']`)!;
};

const clearSearch = async () => { await typeInto(field<HTMLInputElement>("Search notes"), ""); await settle(80); };
const ONBOARDING = "need to fix the onbaording flow";
const expandUnder = async (starts: string) => click(buttons().find(node => node.getAttribute("aria-label")?.startsWith("Expand the pages under") && node.getAttribute("aria-label")?.includes(starts)));

describe("capture", () => {
  it("saves exactly what was typed and clears the box before the save returns", async () => {
    const structure = vi.spyOn(bridgeApi, "structureNote");
    const tasks = vi.spyOn(bridgeApi, "extractNoteTasks");
    let release!: () => void;
    const real = bridgeApi.captureNote;
    vi.spyOn(bridgeApi, "captureNote").mockImplementation(body => new Promise(resolve => { release = () => resolve(real(body)); }));
    await render();
    const box = field<HTMLTextAreaElement>("Capture a note");
    const typed = "  teh idea:\n\tkeep my typos  \n";
    await typeInto(box, typed);
    expect(await press(box, "Enter")).toBe(true);
    expect(box.value).toBe("");
    expect(host.querySelector("ul[aria-label='Notes'] li[aria-busy='true'] [role='status'][aria-label='Saving']")).not.toBeNull();
    await act(async () => { release(); });
    await settle();
    expect(bridgeApi.captureNote).toHaveBeenCalledWith(typed);
    expect(rowTitles()[0]).toContain("teh idea:");
    await openNote("teh idea:");
    expect(editor().getText()).toContain("teh idea:");
    expect(mockReadPage(mockIdOf("teh idea:")).markdown).toBe(typed);
    expect(structure).not.toHaveBeenCalled();
    expect(tasks).not.toHaveBeenCalled();
  });

  it("keeps Shift+Enter as a newline and ignores an empty capture", async () => {
    const capture = vi.spyOn(bridgeApi, "captureNote");
    await render();
    const box = field<HTMLTextAreaElement>("Capture a note");
    await typeInto(box, "line one");
    expect(await press(box, "Enter", { shiftKey: true })).toBe(false);
    await typeInto(box, "   \n ");
    await press(box, "Enter");
    expect(capture).not.toHaveBeenCalled();
  });

  it("keeps a failed capture in the list with Retry and Discard", async () => {
    vi.spyOn(bridgeApi, "captureNote").mockRejectedValue(new Error("disk full"));
    const given = await render();
    const box = field<HTMLTextAreaElement>("Capture a note");
    await typeInto(box, "keep me");
    await press(box, "Enter");
    await settle();
    const failed = host.querySelector("ul[aria-label='Notes'] li[data-capture='failed']")!;
    expect(failed.textContent).toContain("keep me");
    expect(failed.textContent).toContain("Couldn't save");
    expect(given.onError).toHaveBeenCalledWith("The disk is full. Free up some space and try again.");
    await click(button("Discard", failed));
    expect(host.querySelector("li[data-capture='failed']")).toBeNull();
  });

  it("keeps a failed capture recoverable while the next one is typed", async () => {
    const real = bridgeApi.captureNote;
    let fail!: (error: Error) => void;
    vi.spyOn(bridgeApi, "captureNote")
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockImplementation(body => real(body));
    await render();
    const box = field<HTMLTextAreaElement>("Capture a note");
    await typeInto(box, "thought A");
    await press(box, "Enter");
    await typeInto(box, "thought B, half typed");
    await act(async () => { fail(new Error("offline")); });
    await settle();
    expect(box.value).toBe("thought B, half typed");
    const failed = host.querySelector("ul[aria-label='Notes'] li[data-capture='failed']")!;
    expect(failed.textContent).toContain("thought A");
    await click(button("Retry", failed));
    await settle();
    expect(host.querySelector("li[data-capture='failed']")).toBeNull();
    expect(mockListNotes().notes.some(note => note.preview === "thought A")).toBe(true);
    expect(box.value).toBe("thought B, half typed");
  });

  it("focuses the box when asked from anywhere", async () => {
    await render({ captureRequest: 1 });
    expect(document.activeElement).toBe(field("Capture a note"));
  });
});

describe("trails", () => {
  it("offers Add to trail… on a page's menu when the host has trails", async () => {
    const onAddToTrail = vi.fn();
    await render({ onAddToTrail });
    await openNote("Local-first sync libraries");
    await chooseMenuItem(host, "More", "Add to trail…");
    expect(onAddToTrail).toHaveBeenCalledWith(expect.objectContaining({ id: mockIdOf("Local-first sync libraries"), title: "Local-first sync libraries" }));
    // The menu closed behind it.
    expect(menuItems()).toEqual([]);
  });

  it("leaves it out when the host has none", async () => {
    await render();
    await openNote("Local-first sync libraries");
    expect(await openMenuItem(host, "More", "History")).toBeDefined();
    expect(menuItems().map(item => item.textContent)).not.toContain("Add to trail…");
  });
});

describe("open request", () => {
  it("opens the page an open request names", async () => {
    const first = await mockCreatePage({ title: "Linked from chat", content: "" });
    const second = await mockCreatePage({ title: "Another page", content: "" });
    await render({ openRequest: { id: first.id, nonce: 1 } });
    await settle();
    expect(host.querySelector("main")?.textContent).toContain("Linked from chat");
    await act(async () => { root.render(<NotesScreen {...props({ openRequest: { id: second.id, nonce: 2 } })} />); });
    await settle();
    expect(host.querySelector("main")?.textContent).toContain("Another page");
    // The same page asked for again, after the person moved away, opens again.
    await openNote("Linked from chat");
    await act(async () => { root.render(<NotesScreen {...props({ openRequest: { id: second.id, nonce: 3 } })} />); });
    await settle();
    expect(host.querySelector("main")?.textContent).toContain("Another page");
  });

  it("shows the page when its read lands before the first renders settle", async () => {
    // Outside `act`, so React schedules the mount as the app does: the toolbar
    // slot renders once more before the link's own selection applies.
    const page = mockCreatePage({ title: "Linked from chat", content: "" });
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    root.render(<NotesScreen {...props({ openRequest: { id: page.id, nonce: 1 } })} />);
    await vi.waitFor(() => expect(host.querySelector("main article")?.getAttribute("aria-label")).toBe("Linked from chat"));
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
});

describe("loading and failure", () => {
  const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { opened, open }; };
  const main = () => host.querySelector("main")!;
  const list = () => host.querySelector("aside[aria-label='Notes list']")!;

  it("draws the page's outline, titled from the list, while its read is out", async () => {
    const id = mockIdOf("Local-first sync libraries");
    const read = bridgeApi.readNotePage;
    const slow = gate();
    vi.spyOn(bridgeApi, "readNotePage").mockImplementation(async asked => { if (asked === id) await slow.opened; return read(asked); });
    await render();
    await openNote("Local-first sync libraries");
    const outline = main().querySelector("[role='status'][aria-busy='true']");
    expect(outline?.getAttribute("aria-label")).toBe("Opening Local-first sync libraries");
    expect(crumb()).toBe("Local-first sync libraries");
    expect(main().textContent).not.toContain("Opening…");
    expect(main().querySelector("article")).toBeNull();
    await act(async () => { slow.open(); });
    await settle();
    expect(main().querySelector("[aria-busy='true']")).toBeNull();
    expect(main().querySelector("article")?.getAttribute("aria-label")).toBe("Local-first sync libraries");
  });

  it("says a deleted page is gone instead of waiting on it, and leads back to Notes", async () => {
    const page = mockCreatePage({ title: "Deleted since", content: "" });
    mockDeleteNote(page.id);
    const given = await render({ openRequest: { id: page.id, nonce: 1 } });
    const alert = main().querySelector("[role='alert']");
    expect(alert?.textContent).toContain("This page is gone");
    expect(button("Try again", alert!)).toBeUndefined();
    expect(main().querySelector("[aria-busy='true']")).toBeNull();
    expect(given.onError).not.toHaveBeenCalled();
    await click(button("Back to Notes", alert!));
    expect(main().textContent).toContain("Your words, kept as typed");
  });

  it("says why a read failed and opens the page on Try again", async () => {
    const id = mockIdOf("Local-first sync libraries");
    const read = bridgeApi.readNotePage;
    let failures = 1;
    vi.spyOn(bridgeApi, "readNotePage").mockImplementation(async asked => {
      if (asked === id && failures-- > 0) throw new Error("database is locked");
      return read(asked);
    });
    await render();
    await openNote("Local-first sync libraries");
    const alert = main().querySelector("[role='alert']")!;
    expect(alert.textContent).toContain("This page didn't open");
    expect(alert.textContent).toContain("Bridge is busy saving something else. Try again in a moment.");
    await click(button("Try again", alert));
    expect(main().querySelector("[role='alert']")).toBeNull();
    expect(main().querySelector("article")?.getAttribute("aria-label")).toBe("Local-first sync libraries");
  });

  it("draws the list's rows and tabs in outline until the first read lands", async () => {
    const query = bridgeApi.queryDatabase;
    const slow = gate();
    vi.spyOn(bridgeApi, "queryDatabase").mockImplementation(async params => { await slow.opened; return query(params); });
    await render();
    expect(list().querySelector("[role='status'][aria-label='Loading notes']")).not.toBeNull();
    expect(list().textContent).not.toContain("Nothing here yet");
    expect(rowTitles()).toEqual([]);
    await act(async () => { slow.open(); });
    await settle();
    expect(list().querySelector("[aria-label='Loading notes']")).toBeNull();
    expect(rowTitles().some(title => title.startsWith("Local-first sync libraries"))).toBe(true);
  });

  it("asks the tabs' query for rows without their cells, so it opens no page document", async () => {
    const query = vi.spyOn(bridgeApi, "queryDatabase");
    await render();
    expect(query).toHaveBeenCalled();
    for (const [params] of query.mock.calls) expect(params.notesOnly).toBe(true);
  });

  it("says the list did not load, with Try again, instead of an empty list", async () => {
    const listNotes = bridgeApi.listNotes;
    let failures = 1;
    vi.spyOn(bridgeApi, "listNotes").mockImplementation(async params => {
      if (failures-- > 0) throw new Error("bridged is not answering");
      return listNotes(params);
    });
    await render();
    const alert = list().querySelector("[role='alert']")!;
    expect(alert.textContent).toContain("Notes didn't load");
    expect(alert.textContent).toContain("bridged is not answering.");
    expect(list().querySelector("[aria-label='Loading notes']")).toBeNull();
    await click(button("Try again", alert));
    expect(list().querySelector("[role='alert']")).toBeNull();
    expect(rowTitles().some(title => title.startsWith("Local-first sync libraries"))).toBe(true);
  });

  it("lists what All would when the core sends no tabs' database", async () => {
    const listNotes = bridgeApi.listNotes;
    vi.spyOn(bridgeApi, "listNotes").mockImplementation(async params => ({ ...(await listNotes(params)), systemDatabaseId: null }));
    await render();
    expect(list().querySelector("[aria-label='Loading notes']")).toBeNull();
    expect(rowTitles().some(title => title.startsWith("Local-first sync libraries"))).toBe(true);
  });

  it("acts on an open request once, so a later visit does not replay it", async () => {
    const page = mockCreatePage({ title: "Linked once", content: "" });
    const request = { id: page.id, nonce: 1 };
    const onOpenRequestHandled = vi.fn();
    await render({ openRequest: request, onOpenRequestHandled });
    expect(onOpenRequestHandled).toHaveBeenCalledTimes(1);
    await act(async () => { root.render(<NotesScreen {...props({ openRequest: request, onOpenRequestHandled })} />); });
    await settle();
    expect(onOpenRequestHandled).toHaveBeenCalledTimes(1);
  });
});

describe("shared pages", () => {
  it("opens a viewer's shared link in the reader, and my own published page as the page", async () => {
    resetArtifactsMock();
    const onArtifactOpenRequestHandled = vi.fn();
    await render({ artifactOpenRequest: { url: "bridge://a/art_mockshared00000000000002", nonce: 1 }, onArtifactOpenRequestHandled });
    expect(onArtifactOpenRequestHandled).toHaveBeenCalledTimes(1);
    expect(host.querySelector("main article h1")?.textContent).toBe("Onboarding notes");
    expect(host.querySelector("main")?.textContent).toContain("Read only");

    const page = mockCreatePage({ title: "Launch plan", content: "Ship it." });
    const published = mockPublishArtifact({ pageId: page.id }, "Ship it.", "Launch plan");
    await act(async () => { root.render(<NotesScreen {...props({ artifactOpenRequest: { url: published.artifact.links.appUrl, nonce: 2 } })} />); });
    await settle(30);
    expect(host.querySelector("main")?.textContent).not.toContain("Read only");
    expect(host.querySelector("main article")?.getAttribute("aria-label")).toBe("Launch plan");
    // The page of mine that is published carries the Shared badge in the list.
    await click(button("Refresh shared pages"));
    const row = [...host.querySelectorAll('ul[aria-label="Notes"] li')].find(item => item.textContent?.includes("Launch plan"));
    expect(row?.textContent).toContain("Shared");
  });

  it("says Access removed for a link to a page no longer shared with me", async () => {
    resetArtifactsMock();
    mockRevokeShared("art_mockshared00000000000002");
    const given = await render({ artifactOpenRequest: { url: "bridge://a/art_mockshared00000000000002", nonce: 1 } });
    await settle();
    expect(host.querySelector('main [role="alert"] h2')?.textContent).toBe("Access removed");
    expect(given.onError).not.toHaveBeenCalled();
  });

  it("opens a page from the Shared section and duplicates it into my notes", async () => {
    resetArtifactsMock();
    await render();
    const shared = [...host.querySelectorAll('section[aria-label="Shared pages"] ul[aria-label="Shared with me"] button')];
    expect(shared.map(node => node.textContent)).toEqual([expect.stringContaining("Q4 roadmap"), expect.stringContaining("Onboarding notes")]);
    await click(shared[1]);
    expect(host.querySelector("main article h1")?.textContent).toBe("Onboarding notes");
    await click(button("Duplicate to my space"));
    await settle(30);
    expect(host.querySelector("main")?.textContent).not.toContain("Read only");
    expect(mockListNotes().notes.some(note => note.title === "Onboarding notes")).toBe(true);
  });

  it("revalidates an open shared page when the sidebar refreshes after remote revocation", async () => {
    resetArtifactsMock();
    const onboarding = "art_mockshared00000000000002";
    await render({ artifactOpenRequest: { url: `bridge://a/${onboarding}`, nonce: 1 } });
    expect(host.querySelector("main article h1")?.textContent).toBe("Onboarding notes");

    mockRevokeShared(onboarding);
    await click(button("Refresh shared pages"));
    expect(host.querySelector('main [role="alert"] h2')?.textContent).toBe("Access removed");
    expect(host.querySelector('section[aria-label="Shared pages"]')?.textContent).not.toContain("Onboarding notes");
  });

  it("reloads the same artifact when reopened after a republish or revocation", async () => {
    resetArtifactsMock();
    // A viewer's page: the reader reads it again on every open.
    const roadmap = "art_mockshared00000000000002";
    const original = await bridgeApi.readArtifact(roadmap);
    let version = 1;
    const readSpy = vi.spyOn(bridgeApi, "readArtifact").mockImplementation(async id => {
      if (id !== roadmap) return original;
      if (version === 0) throw new Error("This shared page does not exist, or you can no longer open it.");
      return { ...original, version: `v${version}`, markdown: `Version ${version} body.` };
    });

    await render({ artifactOpenRequest: { url: `bridge://a/${roadmap}`, nonce: 1 } });
    expect(host.querySelector("main article")?.textContent).toContain("Version 1 body.");
    expect(readSpy).toHaveBeenCalledTimes(1);

    version = 2;
    await act(async () => { root.render(<NotesScreen {...props({ artifactOpenRequest: { url: `bridge://a/${roadmap}`, nonce: 2 } })} />); });
    await settle(30);
    expect(host.querySelector("main article")?.textContent).toContain("Version 2 body.");
    expect(readSpy).toHaveBeenCalledTimes(2);

    version = 0;
    mockRevokeShared(roadmap);
    await act(async () => { root.render(<NotesScreen {...props({ artifactOpenRequest: { url: `bridge://a/${roadmap}`, nonce: 3 } })} />); });
    await settle(30);
    expect(host.querySelector('main [role="alert"] h2')?.textContent).toBe("Access removed");
    expect(host.querySelector("main article")).toBeNull();
  });

  it("discards stale artifact resolutions when another artifact or a local note is chosen first", async () => {
    resetArtifactsMock();
    const first = "art_mockshared00000000000001";
    const second = "art_mockshared00000000000002";
    const firstResult = await bridgeApi.openArtifactLink(`bridge://a/${first}`);
    const secondResult = await bridgeApi.openArtifactLink(`bridge://a/${second}`);
    const pending = new Map<string, (value: typeof firstResult) => void>();
    vi.spyOn(bridgeApi, "openArtifactLink").mockImplementation(url => new Promise(resolve => { pending.set(url, resolve); }));

    await render();
    // Click A, then click B; B resolves first and A arrives late.
    const sharedButtons = [...host.querySelectorAll<HTMLButtonElement>('section[aria-label="Shared pages"] ul[aria-label="Shared with me"] button')];
    await act(async () => { sharedButtons[0].click(); });
    await act(async () => { sharedButtons[1].click(); });
    await act(async () => { pending.get(`bridge://a/${second}`)!(secondResult); });
    await settle(30);
    expect(host.querySelector("main article h1")?.textContent).toBe("Onboarding notes");

    await act(async () => { pending.get(`bridge://a/${first}`)!(firstResult); });
    await settle(30);
    expect(host.querySelector("main article h1")?.textContent).toBe("Onboarding notes");

    // Start resolving A again, then select a local note before A answers.
    pending.clear();
    await act(async () => { sharedButtons[0].click(); });
    await openNote(ONBOARDING);
    expect(host.querySelector("main")?.textContent).not.toContain("Read only");
    expect(host.querySelector("main article")?.getAttribute("aria-label")).toContain(ONBOARDING);

    await act(async () => { pending.get(`bridge://a/${first}`)!(firstResult); });
    await settle(30);
    expect(host.querySelector("main")?.textContent).not.toContain("Read only");
    expect(host.querySelector("main article")?.getAttribute("aria-label")).toContain(ONBOARDING);
  });

  it("navigates to a child shared page when clicking a published <page> link inside the reader", async () => {
    resetArtifactsMock();
    const parent = "art_mockshared00000000000002";
    const child = "art_mockshared00000000000001";
    const original = await bridgeApi.readArtifact(parent);
    const readOrig = bridgeApi.readArtifact.bind(bridgeApi);
    vi.spyOn(bridgeApi, "readArtifact").mockImplementation(async id => (
      id === parent
        ? { ...original, markdown: `See also:\n\n<page url="bridge://a/${child}">Q4 roadmap</page>` }
        : readOrig(id)
    ));
    await render({ artifactOpenRequest: { url: `bridge://a/${parent}`, nonce: 1 } });
    expect(host.querySelector("main article h1")?.textContent).toBe("Onboarding notes");
    const childLink = host.querySelector<HTMLAnchorElement>(`main a[href="bridge://a/${child}"]`);
    expect(childLink?.textContent).toBe("Q4 roadmap");
    await act(async () => { childLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    await settle(30);
    // I edit that one, so it opens as its copy on this Mac.
    expect(host.querySelector("main article")?.getAttribute("aria-label")).toBe("Q4 roadmap");
    expect(host.querySelector('main [role="region"][aria-label="Shared page"]')).not.toBeNull();
  });
});

describe("shared page copies", () => {
  const ROADMAP = "art_mockshared00000000000001";
  const bar = () => host.querySelector('main [role="region"][aria-label="Shared page"]');
  const openRoadmap = (nonce = 1) => render({ artifactOpenRequest: { url: `bridge://a/${ROADMAP}`, nonce } });
  beforeEach(() => { resetArtifactsMock(); });
  afterEach(() => { vi.useRealTimers(); });
  // One poll tick, then real timers again: the copy closing or locking runs
  // its teardown on real timers, as it would in the app.
  const tick = async () => {
    await act(async () => { vi.advanceTimersByTime(SHARED_SYNC_MS); vi.useRealTimers(); });
    await settle(30);
  };

  it("opens an editor's shared page as an editable copy under the Shared bar, not in the reader", async () => {
    await openRoadmap();
    expect(host.querySelector("main article")?.getAttribute("aria-label")).toBe("Q4 roadmap");
    expect(host.querySelector("main")?.textContent).not.toContain("Read only");
    expect(host.querySelector("main .note-editor")).not.toBeNull();
    expect(bar()?.textContent).toContain("Shared");
    expect(bar()?.textContent).toContain("Editor");
    expect(bar()?.textContent).toContain("A team's page");
    expect(button("Pin offline", bar()!)?.getAttribute("aria-pressed")).toBe("false");
    // The copy lives in the Shared space: never in my list, never shared again from here.
    expect(rowTitles().some(title => title.includes("Q4 roadmap"))).toBe(false);
    expect(button("Share")).toBeUndefined();
    expect(button("More")).toBeUndefined();
  });

  describe("opened by its page id alone", () => {
    const openById = async () => {
      const { pageId } = await bridgeApi.syncSharedPage(ROADMAP);
      return () => render({ openRequest: { id: pageId, nonce: 1 } });
    };
    const article = () => host.querySelector("main article")?.getAttribute("aria-label");
    const ownerActions = () => [button("Publish"), button("Share"), button("More")].filter(Boolean);

    it("is a copy while the list is on its way, and when the list fails", async () => {
      const open = await openById();
      const list = vi.spyOn(bridgeApi, "listNotes").mockReturnValue(new Promise(() => {}));
      await open();
      await settle(30);
      expect(article()).toBe("Q4 roadmap");
      expect(bar()).not.toBeNull();
      expect(ownerActions()).toEqual([]);
      act(() => root.unmount());
      root = createRoot(host);
      list.mockRejectedValue(new Error("database is locked"));
      await open();
      await settle(30);
      expect(bar()).not.toBeNull();
      expect(ownerActions()).toEqual([]);
    });

    it("closes when its first sync says the copy was removed", async () => {
      const open = await openById();
      vi.spyOn(bridgeApi, "syncSharedPage").mockRejectedValue(new Error("Your access to this page ended, so its copy on this Mac was removed."));
      const given = await open();
      await settle(30);
      expect(article()).toBeUndefined();
      expect(given.onError).toHaveBeenCalledWith('Your access to "Q4 roadmap" ended, so its copy on this Mac was removed.');
    });

    it("stays when its first sync fails for another reason", async () => {
      const open = await openById();
      vi.spyOn(bridgeApi, "syncSharedPage").mockRejectedValue(new Error("the server failed"));
      await open();
      await settle(30);
      expect(article()).toBe("Q4 roadmap");
      expect(bar()).not.toBeNull();
    });

    it("is locked when access had already ended", async () => {
      const open = await openById();
      const real = bridgeApi.readNotePage;
      vi.spyOn(bridgeApi, "readNotePage").mockImplementation(async id => {
        const page = await real(id);
        return page.sharedCopy ? { ...page, sharedCopy: { ...page.sharedCopy, revoked: true } } : page;
      });
      await open();
      await settle(30);
      expect(host.querySelector("main .note-editor")).toBeNull();
      expect(host.querySelector('main [role="alert"]')?.textContent).toContain("Your access to this page ended.");
    });
  });

  it("pins the copy offline, and refuses a 26th pin in the bar", async () => {
    await openRoadmap();
    await click(button("Pin offline", bar()!));
    expect(button("Pinned offline", bar()!)?.getAttribute("aria-pressed")).toBe("true");
    await click(button("Pinned offline", bar()!));
    expect(button("Pin offline", bar()!)?.getAttribute("aria-pressed")).toBe("false");

    mockPinOthers(25);
    await click(button("Pin offline", bar()!));
    expect(bar()?.querySelector('[role="alert"]')?.textContent).toBe("You can keep up to 25 shared pages offline. Unpin one first.");
    expect(button("Pin offline", bar()!)?.getAttribute("aria-pressed")).toBe("false");
  });

  it("shows the offline chip when Bridge Cloud can't be reached, and keeps the copy editable", async () => {
    await openRoadmap();
    mockSharedOffline(true);
    await act(async () => { root.render(<NotesScreen {...props({ artifactOpenRequest: { url: `bridge://a/${ROADMAP}`, nonce: 2 } })} />); });
    await settle(30);
    expect(bar()?.querySelector('[role="status"]')?.textContent).toMatch(/^Offline, last synced /);
    expect(host.querySelector("main .note-editor")).not.toBeNull();
  });

  it("syncs the open copy every 15 s only while Bridge has focus", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let focused = false;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    await openRoadmap();
    const sync = vi.spyOn(bridgeApi, "syncSharedPage");
    await act(async () => { vi.advanceTimersByTime(15_000); });
    expect(sync).not.toHaveBeenCalled();
    focused = true;
    await act(async () => { vi.advanceTimersByTime(14_999); });
    expect(sync).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith(ROADMAP);
    // Another page open: the copy stops syncing.
    await openNote(ONBOARDING);
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it("closes an organization's copy when access ends and says it was removed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const given = await openRoadmap();
    mockRevokeShared(ROADMAP);
    await tick();
    expect(given.onError).toHaveBeenCalledWith('Your access to "Q4 roadmap" ended, so its copy on this Mac was removed.');
    expect(host.querySelector("main article")).toBeNull();
    expect(bar()).toBeNull();
  });

  it("locks a person's copy when access ends, then saves it as a personal page or removes it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    await openRoadmap();
    const real = bridgeApi.syncSharedPage.bind(bridgeApi);
    vi.spyOn(bridgeApi, "syncSharedPage").mockImplementation(async id => ({ ...(await real(id)), role: "viewer", orgOwned: false, state: "revoked" }));
    await tick();
    const main = host.querySelector("main")!;
    expect(main.querySelector('[role="alert"]')?.textContent).toContain("Your access to this page ended.");
    expect(main.textContent).toContain("Read only");
    expect(main.querySelector(".note-editor")).toBeNull();
    expect(buttons(main).map(node => node.textContent?.trim())).toEqual(expect.arrayContaining(["Save a personal copy", "Remove from Shared", "Back to Notes"]));

    await click(button("Save a personal copy", main));
    await settle(30);
    expect(host.querySelector("main article")?.getAttribute("aria-label")).toBe("Q4 roadmap");
    expect(bar()).toBeNull();
    expect(host.querySelector("main .note-editor")).not.toBeNull();
    expect(rowTitles().some(title => title.includes("Q4 roadmap"))).toBe(true);
    expect(mockListNotes().notes.find(note => note.title === "Q4 roadmap")?.preview).toContain("Copied from Q4 roadmap");

    // Back on the locked copy, Remove takes it off this Mac.
    await act(async () => { root.render(<NotesScreen {...props({ artifactOpenRequest: { url: `bridge://a/${ROADMAP}`, nonce: 2 } })} />); });
    await settle(30);
    await click(button("Remove from Shared", host.querySelector("main")!));
    expect(host.querySelector("main article")).toBeNull();
    expect(mockListNotes().notes.filter(note => note.title === "Q4 roadmap")).toHaveLength(1);
  });
});

describe("list", () => {
  it("shows the results of the newest search when an older one answers last", async () => {
    await render();
    const realList = bridgeApi.listNotes;
    const held: { query: string; resolve: () => void }[] = [];
    vi.spyOn(bridgeApi, "listNotes").mockImplementation(async params => {
      const result = await realList(params);
      // The whole list read beside each search answers at once; only the
      // searches race.
      if (!params?.query) return result;
      await new Promise<void>(resolve => held.push({ query: params.query!, resolve }));
      return result;
    });
    const search = field<HTMLInputElement>("Search notes");
    await typeInto(search, "onbaording");
    await settle(250);
    await typeInto(search, "sync");
    await settle(250);
    expect(held.map(item => item.query)).toEqual(["onbaording", "sync"]);
    await act(async () => { held[1].resolve(); });
    await settle();
    await act(async () => { held[0].resolve(); });
    await settle();
    expect(rowTitles()).toHaveLength(1);
    expect(rowTitles()[0]).toContain("Local-first sync libraries");
  });
});

describe("pages under pages", () => {
  it("lists a page an agent wrote under another page, in All, in search and on its parent", async () => {
    await render();
    const parentId = mockIdOf(ONBOARDING);
    mockCreatePage({ title: "Onboarding research", content: "what other apps do at step 3", parentId });
    await settle(60);
    // Nested under its parent, closed until its chevron is pressed.
    await expandUnder(ONBOARDING);
    await settle(60);
    expect(rowTitles().some(title => title.includes("Onboarding research"))).toBe(true);
    await typeInto(field<HTMLInputElement>("Search notes"), "Onboarding research");
    await settle(250);
    expect(rowTitles()).toHaveLength(1);
    await typeInto(field<HTMLInputElement>("Search notes"), "");
    await settle(60);
    await openNote(ONBOARDING);
    const pages = host.querySelector("section[aria-label='Pages']")!;
    expect(pages.textContent).toContain("Onboarding research");
    await click(buttons(pages).find(node => node.textContent?.startsWith("Onboarding research")));
    expect(host.querySelector("article")?.getAttribute("aria-label")).toBe("Onboarding research");
  });

  it("keeps the tree collapsed and expanded across re-renders, remembering it", async () => {
    await render();
    const parentId = mockIdOf(ONBOARDING);
    mockCreatePage({ title: "Onboarding research", content: "kept", parentId });
    await settle(60);
    expect(rowTitles().some(title => title.includes("Onboarding research"))).toBe(false);
    await expandUnder(ONBOARDING);
    expect(rowTitles().some(title => title.includes("Onboarding research"))).toBe(true);
    expect(JSON.parse(localStorage.getItem("bridge.notes.expandedPages") ?? "[]")).toContain(parentId);
    // Still expanded after the list re-reads on a page change.
    await openNote(ONBOARDING);
    await settle(120);
    expect(rowTitles().some(title => title.includes("Onboarding research"))).toBe(true);
    await expandUnder(ONBOARDING);
    expect(rowTitles().some(title => title.includes("Onboarding research"))).toBe(false);
  });

  it("still lists a page whose parent is archived", async () => {
    await render();
    const parentId = mockIdOf(ONBOARDING);
    mockCreatePage({ title: "Orphaned research", content: "kept", parentId });
    mockUpdateNote({ id: parentId, state: "archived" });
    await settle(60);
    await clearSearch();
    expect(rowTitles().some(title => title.includes("Orphaned research"))).toBe(true);
  });

  it("opens the tree down to a nested page when it is opened", async () => {
    await render();
    const parentId = mockIdOf(ONBOARDING);
    const child = mockCreatePage({ title: "Deep research", content: "kept", parentId });
    await settle(60);
    expect(rowTitles().some(title => title.includes("Deep research"))).toBe(false);
    await openNote(ONBOARDING);
    const pages = host.querySelector("section[aria-label='Pages']")!;
    await click(buttons(pages).find(node => node.textContent?.startsWith("Deep research")));
    await settle(60);
    expect(mockReadPage(child.id).note.parentId).toBe(parentId);
    expect(rowTitles().some(title => title.includes("Deep research"))).toBe(true);
  });

  it("moves and promotes pages, listing neither itself nor its descendants", async () => {
    await render();
    const onboardId = mockIdOf(ONBOARDING);
    await click(button("New page"));
    const title = field<HTMLTextAreaElement>("Title");
    await typeInto(title, "Holding page");
    await blur(title);
    await settle(60);
    await openNote(ONBOARDING);
    await chooseMenuItem(host, "More", "Move to…");
    const picker = document.querySelector("[aria-label='Move this page']")!;
    const targets = [...picker.querySelectorAll("button")].map(node => node.textContent?.trim() ?? "");
    expect(targets).toContain("Holding page");
    expect(targets.some(label => label.startsWith(ONBOARDING))).toBe(false);
    await click([...picker.querySelectorAll("button")].find(node => node.textContent?.trim() === "Holding page"));
    await settle(60);
    expect(mockReadPage(onboardId).note).toMatchObject({ parentId: mockIdOf("Holding page"), state: "open" });
    // It now sits under its parent, opened down to it while it is open.
    expect(rowTitles().some(label => label.startsWith(ONBOARDING))).toBe(true);
    expect(button("Expand the pages under Holding page")?.getAttribute("aria-expanded")).toBe("true");

    // Promote an inbox capture to a page.
    const capture = await bridgeApi.captureNote("inbox thought");
    await settle(60);
    expect(capture.state).toBe("inbox");
    await openNote("inbox thought");
    await chooseMenuItem(host, "More", "Promote to page");
    await settle(60);
    expect(mockReadPage(capture.id).note.state).toBe("open");
  });
});

describe("archive", () => {
  it("finds and restores an archived page", async () => {
    await render();
    await openNote(ONBOARDING);
    await pick(await property("Status"), "Archived");
    await settle(60);
    expect(rowTitles().some(title => title.startsWith(ONBOARDING))).toBe(false);
    await chooseMenuItem(host, "Filter notes", "Archived");
    expect(rowTitles().some(title => title.startsWith(ONBOARDING))).toBe(true);
    await openNote(ONBOARDING);
    await pick(await property("Status"), "Open");
    await settle(60);
    await chooseMenuItem(host, "Filter notes", "All notes");
    expect(rowTitles().some(title => title.startsWith(ONBOARDING))).toBe(true);
  });
});

describe("history", () => {
  const versionsList = () => document.querySelector("[aria-label='Versions list']")!;
  const entryLabels = () => [...versionsList().querySelectorAll("button")].map(node => node.querySelector("span span.min-w-0")?.textContent);

  it("shows who wrote each version and restores the agent's words", async () => {
    await render();
    await openNote("Local-first sync libraries");
    const original = shown();
    await write(original.replace("Three worth a look", "Two worth a look"));
    await leave();
    await settle(30);
    await chooseMenuItem(host, "More", "History");
    await settle(30);
    expect(entryLabels()).toEqual(["You", "Claude in Research sync engines"]);
    expect(versionsList().querySelector("[aria-current='true']")?.textContent).toContain("Claude in Research sync engines");
    const changes = document.querySelector("[aria-label='Changes']")!;
    expect(changes.querySelector("[data-diff='removed']")?.textContent).toContain("Two worth a look");
    expect(changes.querySelector("[data-diff='added']")?.textContent).toContain("Three worth a look");
    await click(button("Restore this version", document));
    await settle(60);
    expect(document.querySelector("[aria-label='Versions list']")).toBeNull();
    expect(shown()).toBe(original);
    await leave();
    await chooseMenuItem(host, "More", "History");
    await settle(30);
    // The restore is the person's too, minutes after their edit: one run.
    expect(entryLabels()).toEqual(["You", "Claude in Research sync engines"]);
    expect(versionsList().querySelector("button")?.textContent).toContain("2 edits");
  });

  it("stores unsaved typing before a restore", async () => {
    const edit = vi.spyOn(bridgeApi, "editNotePage");
    const restore = vi.spyOn(bridgeApi, "restoreNoteVersion");
    await render();
    await openNote("Local-first sync libraries");
    const original = shown();
    await write(`${original}\n\nunsaved line`);
    await leave();
    await settle(30);
    await write(`${original}\n\nunsaved line\n\nand more`);
    await chooseMenuItem(host, "More", "History");
    await settle(30);
    await click(button("Restore this version", document));
    await settle(60);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(edit.mock.invocationCallOrder[1]).toBeLessThan(restore.mock.invocationCallOrder[0]);
    expect(shown()).toBe(original);
  });
});

describe("Your words", () => {
  it("keeps the blocks you did not touch byte for byte and saves edits with the seq they came from", async () => {
    const edit = vi.spyOn(bridgeApi, "editNotePage");
    await render();
    await openNote(ONBOARDING);
    const page = mockReadPage(mockIdOf(ONBOARDING));
    expect(editor().getText()).toContain("add a skip button");
    // Opening and leaving changes nothing.
    await leave();
    await settle(900);
    expect(edit).not.toHaveBeenCalled();
    await write(`${shown()}\n\nmore`);
    await settle(300);
    expect(field("Save status").textContent).toBe("Unsaved");
    await settle(900);
    // The person's own list style and line breaks are kept; only the new block is new.
    expect(edit).toHaveBeenCalledWith({ id: page.note.id, text: `${page.markdown}\n\nmore`, baseSeq: page.seq, allowDeletingChildren: true });
    expect(field("Save status").textContent).toBe("Edited just now");
    expect(mockReadPage(page.note.id).markdown).toBe(`${page.markdown}\n\nmore`);
  });

  it("reloads on an agent write, and keeps unsaved typing through one", async () => {
    await render();
    await openNote(ONBOARDING);
    const id = mockIdOf(ONBOARDING);
    mockNotesAgentWrite(id, "\nagent line one\n");
    await settle(60);
    expect(shown()).toContain("agent line one");

    const before = shown();
    await write(`MINE ${before}`);
    mockNotesAgentWrite(id, "\nagent line two\n");
    await settle(60);
    expect(shown()).toBe(`MINE ${before}`);
    expect(host.textContent).toContain("This page changed while you were typing");
    await leave();
    await settle(20);
    expect(shown()).toMatch(/^MINE need to fix[\s\S]*agent line one[\s\S]*agent line two/);
    expect(mockReadPage(id).markdown).toMatch(/^MINE need to fix[\s\S]*agent line one[\s\S]*agent line two/);
    expect(host.textContent).not.toContain("This page changed while you were typing");
  });

  it("ignores an older page read that resolves last", async () => {
    await render();
    await openNote(ONBOARDING);
    const id = mockIdOf(ONBOARDING);
    const realRead = bridgeApi.readNotePage;
    const held: { resolve: () => void }[] = [];
    vi.spyOn(bridgeApi, "readNotePage").mockImplementation(async pageId => {
      const page = await realRead(pageId);
      await new Promise<void>(resolve => held.push({ resolve }));
      return page;
    });
    mockNotesAgentWrite(id, "agent line one");
    await settle(60);
    mockNotesAgentWrite(id, "agent line two");
    await settle(60);
    expect(held).toHaveLength(2);
    await act(async () => { held[1].resolve(); });
    await settle();
    await act(async () => { held[0].resolve(); });
    await settle();
    vi.restoreAllMocks();
    expect(shown()).toContain("agent line two");
  });

  it("names the agent and chat that wrote a page, which stays editable", async () => {
    await render();
    await openNote("Local-first sync libraries");
    expect(host.textContent).toContain("Written by Claude in Research sync engines");
    // Drawn as a page, without its leading heading repeating the title.
    const rendered = host.querySelector(".note-editor")!;
    expect(rendered.querySelector("strong")?.textContent).toBe("Yjs");
    expect([...rendered.querySelectorAll("h1")].map(heading => heading.textContent)).not.toContain("Local-first sync libraries");
    expect(host.querySelector("ul[aria-label='Notes'] [aria-current]")?.closest("[data-slot='note-row']")?.querySelector("svg[data-harness='claude']") ?? null).not.toBeNull();
    await write("Mine now");
    await leave();
    // The heading stays in the file; the words under it are yours now.
    expect(mockReadPage(mockIdOf("Local-first sync libraries")).markdown).toBe("# Local-first sync libraries\n\nMine now\n");
  });

  it("saves when the person removes a child page block from the page", async () => {
    const id = mockIdOf(ONBOARDING);
    const child = mockCreatePage({ title: "Subpage", content: "x", parentId: id });
    bridgeApi.editNotePage({ id, append: { content: `\n\n<page url="bridge://p/${child.id}">Subpage</page>\n`, position: "end" } });
    const onError = vi.fn();
    await render({ onError });
    await openNote(ONBOARDING);
    expect(host.textContent).toContain("Subpage");
    await write("just words now");
    await leave();
    await settle(30);
    expect(onError).not.toHaveBeenCalled();
    expect(mockReadPage(id).markdown).toBe("just words now\n");
  });
});

describe("notes list", () => {
  const list = () => host.querySelector("aside[aria-label='Notes list']")!;

  it("collapses and expands from its buttons, remembers it, and follows the shortcut", async () => {
    const given = await render();
    expect(list().className).toContain("md:flex");
    await click(button("Hide the notes list"));
    expect(list().className).toContain("md:hidden");
    expect(localStorage.getItem("bridge.notes.listOpen")).toBe("0");
    await click(button("Show the notes list"));
    expect(list().className).toContain("md:flex");

    // ⌘\ reaches the screen as a new request number.
    await act(async () => { root.render(<NotesScreen {...given} listToggleRequest={1} />); });
    expect(list().className).toContain("md:hidden");
    // Collapsed, an open page offers the list back from its header.
    act(() => root.unmount());
    root = createRoot(host);
    await render();
    expect(list().className).toContain("md:hidden");
    await act(async () => { await bridgeApi.listNotes({}); });
    await click(buttons(list()).find(node => node.textContent?.startsWith(ONBOARDING)));
    await click(button("Show the notes list", host.querySelector("header")!));
    expect(list().className).toContain("md:flex");
    expect(localStorage.getItem("bridge.notes.listOpen")).toBe("1");
  });
});

describe("streaming passes", () => {
  it("draws the structure it is writing, then fills the Structured tab while Structure runs", async () => {
    setMockNotesPassDelay(300);
    await render();
    await openNote(ONBOARDING);
    await click(button("Structure"));
    await click(button("Structure", host.querySelector("[aria-label='Structure options']")!));
    await settle(30);
    expect(host.querySelector("[role='status'][aria-label='Structuring your words']")).not.toBeNull();
    expect(host.textContent).not.toContain("Structure is opt-in");
    await settle(150);
    const live = host.querySelector("section[aria-label='Structured view'][aria-busy='true']");
    expect(live?.querySelector("h2")?.textContent).toContain("need to fix the onbaording flow");
    expect(live?.textContent).not.toContain("Split into note");
    await settle(300);
    expect(host.querySelector("section[aria-label='Structured view'][aria-busy='true']")).toBeNull();
    expect(host.querySelector("section[aria-label='Structured view']")?.textContent).toContain("Split into note");
  });

  it("shows the tasks Turn into tasks is writing as drafts until it settles", async () => {
    // The pass streams at 1/3 and 2/3 of its length and settles at the end.
    // Poll inside that window rather than sample one instant of it: a loaded
    // runner can stall a timer past a narrow window.
    setMockNotesPassDelay(1500);
    await render();
    await openNote(ONBOARDING);
    await click(button("Turn into tasks"));
    await click(button("Turn into tasks", host.querySelector("[aria-label='Turn into tasks options']")!));
    const draftLabels = () => [...host.querySelectorAll("section[aria-label='Tasks'] li[data-draft]")].map(item => item.getAttribute("aria-label"));
    for (let round = 0; round < 60 && draftLabels().length === 0; round++) await settle(25);
    const drafts = draftLabels();
    expect(drafts.length).toBeGreaterThan(0);
    expect(drafts[0]).toContain("need to fix the onbaording flow");
    expect(host.querySelector("section[aria-label='Tasks'] [role='status'][aria-label='Finding tasks']")).not.toBeNull();
    for (let round = 0; round < 80 && host.querySelectorAll("li[data-draft]").length > 0; round++) await settle(25);
    expect(host.querySelectorAll("li[data-draft]")).toHaveLength(0);
    expect(host.querySelector("section[aria-label='Tasks']")?.textContent).toContain("add a skip button");
  });

  it("ignores progress for another page", async () => {
    setMockNotesPassDelay(300);
    await render();
    await openNote("Local-first sync libraries");
    await bridgeApi.structureNote(mockIdOf(ONBOARDING), "claude");
    await settle(250);
    expect(host.querySelector("section[aria-label='Structured view']")).toBeNull();
    expect(host.querySelectorAll("li[data-draft]")).toHaveLength(0);
  });
});

describe("Structure", () => {
  it("adds a second view with quotes, leaves your words alone, and goes stale on an edit", async () => {
    await render();
    await openNote(ONBOARDING);
    const original = shown();
    await click(button("Structure"));
    const picker = host.querySelector("[aria-label='Structure options']")!;
    const harnesses = picker.querySelector("[role='listbox'][aria-label='Harness']")!;
    expect(selectedLabel(harnesses)).toBe("Claude");
    expect(optionLabels(harnesses)).toEqual(["Claude", "Codex"]);
    await click(button("Structure", picker));
    await settle(80);
    const view = host.querySelector("section[aria-label='Structured view']")!;
    expect(view.textContent).toContain("Split into note");
    expect([...view.querySelectorAll("blockquote")].map(quote => quote.textContent)).toContain("add a skip button");
    await chooseMenuItem(host, "View", "Your words");
    expect(shown()).toBe(original);

    await write(`${original}\n\nnew thought`);
    await leave();
    await chooseMenuItem(host, "View", "Structured, out of date");
    expect(host.textContent).toContain("Your words changed since this was built.");
    expect(button("Re-structure")?.getAttribute("aria-label")).toBe("Structure");
  });

  it("runs Structure on the latest words, after the save in flight and the typing since", async () => {
    const realEdit = bridgeApi.editNotePage;
    let release!: () => void;
    const edit = vi.spyOn(bridgeApi, "editNotePage")
      .mockImplementationOnce(params => new Promise(resolve => { release = () => resolve(realEdit(params)); }))
      .mockImplementation(params => realEdit(params));
    let structuredText = "";
    const realStructure = bridgeApi.structureNote;
    const structure = vi.spyOn(bridgeApi, "structureNote").mockImplementation((id, harness) => {
      structuredText = mockReadPage(id).markdown;
      return realStructure(id, harness);
    });
    await render();
    await openNote(ONBOARDING);
    const original = shown();
    await write(`${original}\n\nfirst thought`);
    await leave();
    await write(`${original}\n\nfirst thought\n\nLATEST THOUGHT`);
    await click(button("Structure"));
    await click(button("Structure", host.querySelector("[aria-label='Structure options']")!));
    expect(structure).not.toHaveBeenCalled();
    await act(async () => { release(); });
    await settle(30);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(structure).toHaveBeenCalledTimes(1);
    expect(structuredText).toContain("LATEST THOUGHT");
  });

  it("splits an item into its own note", async () => {
    await render();
    await openNote(ONBOARDING);
    await click(button("Structure"));
    await click(button("Structure", host.querySelector("[aria-label='Structure options']")!));
    await settle(80);
    await click(button('Split "add a skip button" into a note'));
    await settle(60);
    expect(host.textContent).toContain('Saved "add a skip button" as its own note.');
    expect(rowTitles().some(title => title.includes("add a skip button"))).toBe(true);
  });

  it("shows why a pass failed", async () => {
    await render();
    await click(button("New page"));
    await click(button("Structure"));
    await click(button("Structure", host.querySelector("[aria-label='Structure options']")!));
    await settle(120);
    expect(host.querySelector("[role='alert']")?.textContent).toBe("Structure couldn't run. There is nothing to structure yet.");
  });

  it("explains why nothing can run when no harness is signed in, and capture still works", async () => {
    await render({ adapters: [adapter("claude", false), adapter("cursor")] });
    await openNote(ONBOARDING);
    await click(button("Turn into tasks"));
    const picker = host.querySelector("[aria-label='Turn into tasks options']")!;
    expect(picker.textContent).toContain("No harness can run this: sign in to Claude, Codex or OpenCode.");
    expect(button("Turn into tasks", picker)).toBeUndefined();
    const box = field<HTMLTextAreaElement>("Capture a note");
    await typeInto(box, "still works");
    await press(box, "Enter");
    await settle();
    expect(rowTitles()[0]).toContain("still works");
  });
});

describe("tasks and Start", () => {
  async function withTasks(overrides: Partial<NotesScreenProps> = {}) {
    const given = await render(overrides);
    await openNote(ONBOARDING);
    await click(button("Turn into tasks"));
    await click(button("Turn into tasks", host.querySelector("[aria-label='Turn into tasks options']")!));
    await settle(80);
    return given;
  }

  it("lists tasks with their quotes", async () => {
    await withTasks();
    const tasks = host.querySelector("section[aria-label='Tasks']")!;
    expect([...tasks.querySelectorAll("blockquote")].map(quote => quote.textContent)).toEqual([
      "need to fix the onbaording flow, ppl drop at step 3", "add a skip button", "shorter copy on the welcome screen",
    ]);
  });

  it("starts a direct chat with No project, then a chat in a project, and offers Open chat", async () => {
    const given = await withTasks();
    await click(button("Start add a skip button"));
    const picker = host.querySelector("[aria-label='Start a chat']")!;
    const project = picker.querySelector("[role='listbox'][aria-label='Project']")!;
    expect(selectedLabel(project)).toBe("No project");
    expect(optionLabels(project)).toEqual(["No project", "Bridge", "Landing site"]);
    expect(selectedLabel(picker.querySelector("[role='listbox'][aria-label='Chat harness']")!)).toBe("Claude");
    await click(button("Start", picker));
    await settle(60);
    expect(given.onStartChat).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: null, harness: "claude" }));
    const brief = vi.mocked(given.onStartChat).mock.calls[0][0].message;
    expect(brief.startsWith("Task: add a skip button")).toBe(true);
    expect(brief).toContain("> - add a skip button");
    expect(brief).toContain("need to fix the onbaording flow");
    const task = mockReadPage(mockIdOf(ONBOARDING)).tasks.find(item => item.title === "add a skip button")!;
    expect(task).toMatchObject({ state: "doing", sessionIds: ["session-new"] });
    const row = host.querySelector("li[aria-label='add a skip button']")!;
    expect(button("Start add a skip button", row)).toBeUndefined();
    expect(row.querySelector("[role='status']")?.textContent).toBe("Chat linked");
    await click(button("Open chat", row));
    expect(given.onOpenChat).toHaveBeenCalledWith("session-new");

    await click(button("Start shorter copy on the welcome screen"));
    const second = host.querySelector("[aria-label='Start a chat']")!;
    await pick(second.querySelector("[role='listbox'][aria-label='Project']")!, "Landing site");
    await pick(second.querySelector("[role='listbox'][aria-label='Chat harness']")!, "Cursor");
    await click(button("Start", second));
    await settle(60);
    expect(given.onStartChat).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: "demo-2", harness: "cursor" }));
    expect(button("Open chat", host.querySelector("li[aria-label='shorter copy on the welcome screen']")!)).toBeDefined();
  });

  it("tracks a linked chat live and lets the person finish and reopen the task", async () => {
    const given = await withTasks({ sessions: [{ ...SESSIONS[0], id: "session-new", status: "working" }] });
    await click(button("Start add a skip button"));
    await click(button("Start", host.querySelector("[aria-label='Start a chat']")!));
    await settle(60);
    const row = () => host.querySelector("li[aria-label='add a skip button']")!;
    expect(row().querySelector("[role='status']")?.textContent).toBe("Running");
    expect(button("Start add a skip button", row())).toBeUndefined();
    for (const [status, label] of [["waiting", "Needs you"], ["ready", "Ready to review"], ["failed", "Failed"], ["stopped", "Stopped"], ["completed", "Finished"]] as const) {
      await act(async () => { root.render(<NotesScreen {...given} sessions={[{ ...SESSIONS[0], id: "session-new", status }]} />); });
      expect(row().querySelector("[role='status']")?.textContent).toBe(label);
      expect(button("Open chat", row())).toBeDefined();
    }
    await click(button("Mark add a skip button done", row()));
    await settle(60);
    expect(row().querySelector("[role='status']")?.textContent).toBe("Done");
    expect(mockReadPage(mockIdOf(ONBOARDING)).tasks.find(task => task.title === "add a skip button")?.state).toBe("done");
    await click(button("Reopen add a skip button", row()));
    await settle(60);
    expect(mockReadPage(mockIdOf(ONBOARDING)).tasks.find(task => task.title === "add a skip button")?.state).toBe("doing");
    expect(row().querySelector("[role='status']")?.textContent).toBe("Finished");
    expect(button("Start add a skip button", row())).toBeUndefined();
    await click(button("add a skip button", row()));
    expect(button("New chat")).toBeDefined();
    expect(button("Start a chat")).toBeUndefined();
  });

  it("creates one chat for repeated Start clicks and allows retry after a failed start", async () => {
    let finish!: (id: string | undefined) => void;
    const onStartChat = vi.fn(() => new Promise<string | undefined>(resolve => { finish = resolve; }));
    await withTasks({ onStartChat });
    await click(button("Start add a skip button"));
    const start = button("Start", host.querySelector("[aria-label='Start a chat']")!)!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    expect(onStartChat).toHaveBeenCalledTimes(1);
    expect(start.getAttribute("aria-busy")).toBe("true");
    expect(host.querySelector("li[aria-label='add a skip button'] button[aria-label='Start add a skip button']")?.getAttribute("aria-busy")).toBe("true");
    await act(async () => { finish(undefined); });
    await settle();
    expect(mockReadPage(mockIdOf(ONBOARDING)).tasks.find(task => task.title === "add a skip button")?.sessionIds).toEqual([]);
    await click(button("Start", host.querySelector("[aria-label='Start a chat']")!));
    expect(onStartChat).toHaveBeenCalledTimes(2);
    await click(button("Mark add a skip button done"));
    await act(async () => { finish("session-new"); });
    await settle(60);
    expect(button("Start add a skip button")).toBeUndefined();
    expect(button("Open chat", host.querySelector("li[aria-label='add a skip button']")!)).toBeDefined();
    expect(mockReadPage(mockIdOf(ONBOARDING)).tasks.find(task => task.title === "add a skip button")?.state).toBe("done");
  });

  it("does not offer Start for an unlinked task marked done", async () => {
    await withTasks();
    await click(button("Mark add a skip button done"));
    await settle(60);
    expect(button("Start add a skip button")).toBeUndefined();
    expect(host.querySelector("li[aria-label='add a skip button'] [role='status']")?.textContent).toBe("Done");
    await click(button("Reopen add a skip button"));
    await settle(60);
    expect(button("Start add a skip button")).toBeDefined();
    await click(button("Mark add a skip button done"));
    await settle(60);
    await click(button("add a skip button", host.querySelector("li[aria-label='add a skip button']")!));
    expect(button("Start a chat")).toBeUndefined();
    await pick(await property("Status"), "Archived");
    await settle(60);
    expect(button("Start a chat")).toBeUndefined();
  });

  it("starts a chat with the latest words, even before they autosave", async () => {
    const given = await render();
    await openNote(ONBOARDING);
    const original = shown();
    await write(`${original}\n\nLATEST CHAT REQUIREMENT`);
    await click(button("Start a chat"));
    await click(button("Start", host.querySelector("[aria-label='Start a chat']")!));
    await settle(60);
    expect(given.onStartChat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(given.onStartChat).mock.calls[0][0].message).toContain("LATEST CHAT REQUIREMENT");
  });

  it("does not count archived tasks as completed", async () => {
    await withTasks();
    for (const task of mockReadPage(mockIdOf(ONBOARDING)).tasks) {
      await act(async () => { await bridgeApi.updateNote({ id: task.id, state: "archived" }); });
    }
    await settle(60);
    const tasks = host.querySelector("section[aria-label='Tasks']")!;
    expect(tasks.textContent).toContain("No open tasks");
    expect(tasks.textContent).not.toContain("All done");
    expect(button("Start add a skip button", tasks)).toBeUndefined();
  });

  it("preselects the page's project when it has one", async () => {
    await withTasks();
    await pick(await property("Project"), "Bridge");
    await settle(60);
    await click(button("Start add a skip button"));
    expect(selectedLabel(host.querySelector("[aria-label='Start a chat'] [role='listbox'][aria-label='Project']")!)).toBe("Bridge");
  });

  it("deletes a page with its tasks after saying how many go", async () => {
    await withTasks();
    await chooseMenuItem(host, "More", "Delete page");
    expect(document.querySelector("[role='alertdialog']")?.textContent).toContain("Delete this note and its 3 tasks?");
    await click(button("Delete", document.querySelector("[role='alertdialog']")!));
    await settle(60);
    expect(rowTitles().some(title => title.includes("onbaording"))).toBe(false);
    expect(host.querySelector("textarea[aria-label='Your words']")).toBeNull();
  });

  it("exports a page from its menu, saving what was typed first", async () => {
    const exported = vi.spyOn(bridgeApi, "exportNotePage");
    const clicked: string[] = [];
    URL.createObjectURL = vi.fn(() => "blob:test");
    URL.revokeObjectURL = vi.fn();
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.download); });
    await render();
    await openNote(ONBOARDING);
    const labels = (await openMenuItem(host, "More", "Export as Markdown")) ? menuItems().map(item => item.textContent?.trim()) : [];
    expect(labels).toEqual(expect.arrayContaining(["Export as Markdown", "Export as HTML", "Print or save as PDF"]));
    await act(async () => { menuItems().find(item => item.textContent?.trim() === "Export as Markdown")!.click(); });
    // Saving what was typed comes first, so wait for the export instead of a fixed delay.
    await vi.waitFor(() => expect(clicked).toHaveLength(1));
    expect(exported).toHaveBeenCalledWith(mockIdOf(ONBOARDING));
    expect(clicked[0]).toMatch(/\.md$/);
    anchor.mockRestore();
  });
});

describe("projects stay optional", () => {
  it("lists every project plus No project, and links or clears one", async () => {
    const update = vi.spyOn(bridgeApi, "updateNote");
    await render();
    await openNote(ONBOARDING);
    const project = await property("Project");
    expect(optionLabels(project)).toEqual(["No project", "Bridge", "Landing site"]);
    await pick(project, "Landing site");
    expect(update).toHaveBeenLastCalledWith({ id: mockIdOf(ONBOARDING), workspaceId: "demo-2" });
    await settle(60);
    await pick(await property("Project"), "No project");
    expect(update).toHaveBeenLastCalledWith({ id: mockIdOf(ONBOARDING), clearWorkspace: true });
  });

  it("disables nothing when there are no projects", async () => {
    await render({ workspaces: [] });
    await openNote(ONBOARDING);
    expect(optionLabels(await property("Project"))).toEqual(["No project"]);
    for (const label of ["Structure", "Turn into tasks", "Start a chat"]) expect((button(label) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("links between pages", () => {
  const rename = async (from: string, to: string) => {
    await openNote(from);
    const title = field<HTMLTextAreaElement>("Title");
    await typeInto(title, to);
    await blur(title);
    await settle(60);
  };

  it("renders the Backlinks section for a page others [[link]] to, and opens one", async () => {
    await render();
    await rename(ONBOARDING, "Onboarding");
    await openNote("Local-first sync libraries");
    await write(`${shown()}\n\nSee [[Onboarding]].\n`);
    await leave();
    await settle(60);
    await openNote("Onboarding");
    const backlinks = host.querySelector("section[aria-label='Backlinks']")!;
    expect(backlinks).not.toBeNull();
    expect(backlinks.textContent).toContain("Local-first sync libraries");
    expect(backlinks.textContent).toContain("See Onboarding.");
    await click(buttons(backlinks).find(node => node.textContent?.includes("Local-first sync libraries")));
    expect(host.querySelector("article")?.getAttribute("aria-label")).toBe("Local-first sync libraries");
  });

  it("carries a rename into the [[ links]] other pages hold", async () => {
    await render();
    await rename(ONBOARDING, "Onboarding");
    await openNote("Local-first sync libraries");
    await write(`${shown()}\n\nSee [[Onboarding|the plan]].\n`);
    await leave();
    await settle(60);
    await rename("Onboarding", "Inbox plan");
    await settle(60);
    const sync = mockReadPage(mockIdOf("Local-first sync libraries"));
    expect(sync.markdown).toContain("[[Inbox plan|the plan]]");
  });

  it("opens the page a wiki link names while a search hides it, making no copy", async () => {
    await render();
    await rename(ONBOARDING, "Onboarding");
    await openNote("Local-first sync libraries");
    await write(`${shown()}\n\nSee [[Onboarding]].\n`);
    await leave();
    await settle(60);
    await typeInto(field<HTMLInputElement>("Search notes"), "Local-first");
    await settle(250);
    expect(rowTitles().some(title => title.startsWith("Onboarding"))).toBe(false);
    await click(host.querySelector<HTMLButtonElement>("button[aria-label='Open the page Onboarding']")!);
    await settle(60);
    expect(host.querySelector("article")?.getAttribute("aria-label")).toBe("Onboarding");
    expect(mockListNotes({ includeArchived: true }).notes.filter(note => note.title === "Onboarding")).toHaveLength(1);
  });

  it("makes an unresolved wiki link's page once, however fast it is clicked", async () => {
    await render();
    await openNote(ONBOARDING);
    await write(`${shown()}\n\nLater: [[Twice clicked]].\n`);
    await settle(300);
    const pill = host.querySelector<HTMLButtonElement>("button[aria-label='Open the page Twice clicked']")!;
    await act(async () => { pill.click(); pill.click(); });
    await settle(120);
    expect(mockListNotes({ includeArchived: true }).notes.filter(note => note.title === "Twice clicked")).toHaveLength(1);
  });

  it("keeps every page known when a search keystroke cuts in on a change's read", async () => {
    await render();
    const search = field<HTMLInputElement>("Search notes");
    await typeInto(search, "syn");
    await settle(250);
    const realList = bridgeApi.listNotes;
    vi.spyOn(bridgeApi, "listNotes").mockImplementation(async params => {
      const result = await realList(params);
      if (!params?.query) await new Promise(resolve => setTimeout(resolve, 400));
      return result;
    });
    mockCreatePage({ title: "Fresh one", content: "x" });
    await settle(20);
    await typeInto(search, "sync");
    await settle(1000);
    await openNote("Local-first sync libraries");
    await chooseMenuItem(host, "More", "Move to…");
    const picker = document.querySelector("[aria-label='Move this page']")!;
    expect([...picker.querySelectorAll("button")].map(node => node.textContent?.trim())).toContain("Fresh one");
  });

  it("opens an unresolved wiki link by making the page", async () => {
    await render();
    await openNote(ONBOARDING);
    await write(`${shown()}\n\nLater: [[Unopened path]].\n`);
    await settle(300);
    const pill = [...host.querySelectorAll("button[aria-label='Open the page Unopened path']")][0]!;
    await click(pill);
    await settle(60);
    expect(host.querySelector("article")?.getAttribute("aria-label")).toBe("Unopened path");
    expect(rowTitles().some(title => title.includes("Unopened path"))).toBe(true);
  });
});

function mockIdOf(text: string): string {
  const note = mockListNotes({ includeArchived: true }).notes.find(item => !item.parentId && `${item.title ?? ""}\n${item.preview}`.includes(text));
  if (!note) throw new Error(`no note with ${text}`);
  return note.id;
}

describe("databases", () => {
  const makeBooks = () => {
    const made = mockCreateDatabase({ title: "Books", properties: [{ name: "Rating", type: "number" }] });
    const rating = made.database!.properties[0].id;
    const row = mockCreatePage({ title: "DDIA", parentId: made.note.id });
    mockUpdateNote({ id: row.id, values: { [rating]: 4 } });
    return { id: made.note.id, rating, row: row.id };
  };
  const tableTitles = () => [...host.querySelectorAll("[role=grid] [role=row]")].slice(1).map(row => row.querySelector("[role=gridcell]")?.textContent?.replace(/Open$/, ""));
  const tableCell = (row: number, col: number) => [...host.querySelectorAll("[role=grid] [role=row]")][row + 1].querySelectorAll("[role=gridcell]")[col];

  it("a database page shows its table above a collapsed description", async () => {
    makeBooks();
    await render();
    await openNote("Books");
    await settle(40);
    expect(tableTitles()).toEqual(["DDIA"]);
    expect(tableCell(0, 1)?.textContent).toBe("4");
    // The rows are the table, not a list of pages, and a database has no Type.
    expect(host.querySelector("section[aria-label='Pages']")).toBeNull();
    await click(button("Properties"));
    expect(button("Status", host.querySelector("article dl")!)).toBeDefined();
    expect(button("Type", host.querySelector("article dl")!)).toBeUndefined();
    // The description is one line until asked for.
    expect(host.querySelector<HTMLElement>(".note-editor")!.closest("[hidden]")).not.toBeNull();
    await click(button("Add a description"));
    expect(host.querySelector<HTMLElement>(".note-editor")!.closest("[hidden]")).toBeNull();
    const article = host.querySelector("article")!;
    expect(article.querySelector("[role=grid]")!.compareDocumentPosition(article.querySelector(".note-editor")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a row page lists its properties and an edit there updates the table", async () => {
    const books = makeBooks();
    await render();
    await openNote("Books");
    await settle(40);
    await click(button("Open DDIA"));
    await settle(40);
    const panel = host.querySelector("[aria-label='Row properties']")!;
    expect(panel.textContent).toContain("Rating");
    expect(button("Rating", panel)?.textContent).toBe("4");
    await click(button("Rating", panel));
    const box = field<HTMLInputElement>("Rating");
    await typeInto(box, "5");
    await press(box, "Enter");
    await settle(40);
    expect(mockReadPage(books.row).values).toEqual({ [books.rating]: 5 });
    await openNote("Books");
    await settle(40);
    expect(tableCell(0, 1)?.textContent).toBe("5");
  });

  it("New database makes a database and the tree shows it with a table icon", async () => {
    await render();
    await click(button("New database"));
    await settle(40);
    expect(host.querySelector("article textarea[aria-label='Title']")).not.toBeNull();
    expect((host.querySelector("article textarea[aria-label='Title']") as HTMLTextAreaElement).value).toBe("Untitled database");
    expect(host.querySelector("[role=grid]")).not.toBeNull();
    const row = [...host.querySelectorAll("ul[aria-label='Notes'] [data-slot='note-row']")].find(node => node.textContent?.includes("Untitled database"))!;
    expect(row.querySelector("[aria-label=Database]")).not.toBeNull();
  });
});

describe("the list's saved views", () => {
  const trigger = () => buttons().find(node => node.getAttribute("aria-label")?.startsWith("Filter notes: "))!;
  const viewNames = async () => {
    await openMenuItem(host, "Filter notes", "");
    const names = menuItems().filter(item => item.getAttribute("role") === "menuitemradio").map(item => item.textContent);
    await click(trigger());
    return names;
  };
  const show = async (name: string) => { await chooseMenuItem(host, "Filter notes", name); await settle(); };
  // The builders float in the page body, outside the screen's root.
  const floating = (name: string) => buttons(document.body).find(node => node.getAttribute("aria-label") === name || node.textContent?.trim() === name);
  const task = (title: string, state: string) => { const made = mockCreatePage({ title, kind: "task", parentId: mockIdOf(ONBOARDING) }); mockUpdateNote({ id: made.id, state }); return made.id; };

  it("the views are the system ones and show the same lists as before", async () => {
    task("Ship the skip button", "open");
    await render();
    expect(await viewNames()).toEqual(["All notes", "Inbox", "Pages", "Tasks", "Ideas", "In progress with an agent", "Archived"]);
    // All leaves child tasks under their page, as it always has.
    expect(rowTitles().some(title => title.includes("Ship the skip button"))).toBe(false);
    await show("Tasks");
    expect(rowTitles()).toHaveLength(1);
    expect(rowTitles()[0]).toMatch(/^Ship the skip button/);
    await show("Inbox");
    expect(rowTitles().some(title => title.includes(ONBOARDING))).toBe(true);
    expect(rowTitles().some(title => title.includes("Local-first sync libraries"))).toBe(false);
  });

  it("editing the Tasks view narrows it, and Reset to defaults restores it", async () => {
    task("Ship the skip button", "open");
    task("Shorten the welcome copy", "doing");
    await render();
    await show("Tasks");
    expect(rowTitles()).toHaveLength(2);
    await show("Edit view");
    await click(button("Filter, 2"));
    await click(floating("Add a filter"));
    const choose = async (label: string, value: string) => { await chooseOption(document.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`)!, value); await settle(); };
    await choose("Filter 3 property", "state");
    await choose("Filter 3 value", "doing");
    expect(rowTitles()).toHaveLength(1);
    expect(rowTitles()[0]).toMatch(/^Shorten the welcome copy/);
    await click(button("Save for everyone"));
    expect(rowTitles()).toHaveLength(1);
    // Saved: a fresh screen shows the narrowed tab.
    act(() => root.unmount());
    root = createRoot(host);
    await render();
    await show("Tasks");
    expect(rowTitles()).toHaveLength(1);
    await click(button("Notes settings"));
    await click(button("Reset views to defaults"));
    await settle(40);
    expect(await viewNames()).toEqual(["All notes", "Inbox", "Pages", "Tasks", "Ideas", "In progress with an agent", "Archived"]);
    await show("Tasks");
    expect(rowTitles()).toHaveLength(2);
  });

  it("hide removes a view, but never the last", async () => {
    await render();
    await show("Ideas");
    await show("Hide view");
    await settle(40);
    expect(await viewNames()).not.toContain("Ideas");
    for (const name of ["Inbox", "Pages", "Tasks", "In progress with an agent", "Archived"]) {
      await show(name);
      await show("Hide view");
      await settle(40);
    }
    expect(await viewNames()).toEqual(["All notes"]);
    expect((await openMenuItem(host, "Filter notes", "Hide view"))?.disabled).toBe(true);
  });

  it("keeps a view's unsaved edit when saving it fails", async () => {
    await render();
    await show("Tasks");
    await show("Edit view");
    await click(button("Sort"));
    await click(floating("Add a sort"));
    vi.spyOn(bridgeApi, "saveDatabaseView").mockRejectedValueOnce(new Error("disk full"));
    await click(button("Save for everyone"));
    await settle(40);
    expect(button("Save for everyone")).toBeDefined();
    expect(button("Sort, 1")).toBeDefined();
  });

  it("never lets an older list read replace the newest page list", async () => {
    await render();
    await openNote("Local-first sync libraries");
    const parent = mockIdOf("Local-first sync libraries");
    const real = bridgeApi.queryDatabase.bind(bridgeApi);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    vi.spyOn(bridgeApi, "queryDatabase").mockImplementation(async params => { if (first) { first = false; await gate; } return real(params); });
    // Refresh A starts and holds on its tab read.
    mockNotesAgentWrite(parent, "a line from an agent");
    await settle(60);
    // A child page arrives, and refresh B completes around A.
    mockCreatePage({ title: "Findings", parentId: parent });
    await settle(60);
    expect(host.querySelector("section[aria-label='Pages']")?.textContent).toContain("Findings");
    await act(async () => { release(); });
    await settle(60);
    expect(host.querySelector("section[aria-label='Pages']")?.textContent).toContain("Findings");
  });

  it("keeps the open note on transient refresh errors and reports once until a refresh succeeds", async () => {
    const onError = vi.fn();
    await render({ onError });
    await openNote("Local-first sync libraries");
    const pageId = mockIdOf("Local-first sync libraries");

    const realRead = bridgeApi.readNotePage.bind(bridgeApi);
    let shouldFail = true;
    vi.spyOn(bridgeApi, "readNotePage").mockImplementation(async id => {
      if (id === pageId && shouldFail) throw new Error("daemon temporarily unreachable");
      return realRead(id);
    });

    // Two consecutive live updates fail with a non-gone error: note stays open, error reported once.
    mockNotesAgentWrite(pageId, "first update");
    await settle(60);
    mockNotesAgentWrite(pageId, "second update");
    await settle(60);
    expect(host.textContent).toContain("Local-first sync libraries");
    expect(onError).toHaveBeenCalledTimes(1);

    // A successful refresh clears the reported flag so a later failure reports again.
    shouldFail = false;
    mockNotesAgentWrite(pageId, "third update");
    await settle(60);
    shouldFail = true;
    mockNotesAgentWrite(pageId, "fourth update");
    await settle(60);
    expect(onError).toHaveBeenCalledTimes(2);
  });
});

