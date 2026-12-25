// @vitest-environment jsdom
// The Memory screen (testing/feat-memory-story.md): lists grouped by the chat
// they came from, rows that open onto their story, answers that can be taken
// back, a read generation so a slow read never lands over a newer one, and no
// state while closed.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { AdapterDescriptor, MemoryChangedPayload, MemoryDreamReport, MemoryExtractionSettings, MemoryModelSettings, MemoryRecord, MemoryRetentionSettings, MemoryStory, MemoryStoryChat } from "../types";
import { MemoryDialog } from "./MemoryDialog";
import { bodyLength, groupBySource, rowTitle } from "./memory/model";
import { chooseMenuItem, menuItems, openSearch } from "../testing/controls";

const record = (id: string, body: string, kind = "preference"): MemoryRecord => ({
  id,
  scopeKey: "account:local",
  kind,
  body,
  provenance: "user_explicit",
  status: "active",
  validFrom: "2026-08-20T00:00:00Z",
  createdAt: "2026-08-20T00:00:00Z",
  updatedAt: "2026-08-20T00:00:00Z",
});

let container: HTMLDivElement;
let root: Root;
let store: MemoryRecord[];
let extractionSettings: MemoryExtractionSettings;
let memoryModel: MemoryModelSettings;
let memoryHandler: ((payload: MemoryChangedPayload) => void) | undefined;
let maxRecords: number;
let chats: MemoryStoryChat[];
let stories: Record<string, Partial<MemoryStory>>;

const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };

function mount(overrides: Partial<Parameters<typeof MemoryDialog>[0]> = {}) {
  act(() => {
    root.render(<MemoryDialog open onClose={() => {}} onError={() => {}} {...overrides} />);
  });
}

const textarea = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
const buttonByText = (needle: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes(needle))!;
const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === name);
const tab = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Memory views"] button')].find(button => button.textContent?.startsWith(name))!;
const click = (element: Element) => {
  act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
};
/** The rail lists the sections of a tab; the dropdown for narrow windows is a combobox. */
const section = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('nav[data-slot="section-rail"] button:not([role="combobox"])')].find(button => button.textContent?.startsWith(name))!;
/** The form opens from the toolbar; a memory's story and actions open from its row. */
const compose = () => { if (!document.querySelector("textarea")) click(buttonByText("Add memory")); };
const memoryRow = (body: string) =>
  [...document.querySelectorAll<HTMLElement>("[data-memory]")].find(row => row.textContent?.includes(body))!;
const openMemory = async (body: string) => {
  const row = memoryRow(body);
  if (!row.querySelector("[data-memory-detail]")) click(row.querySelector("button[aria-expanded]")!);
  await flush();
  return row;
};
const inMemory = async (body: string, action: string) =>
  [...(await openMemory(body)).querySelectorAll("button")].find(button => button.textContent === action || button.getAttribute("aria-label") === action)!;
/** Sends what could still be undone, as leaving the page does. */
const settleUndo = async () => {
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  await flush();
};
const byLabel = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const menuItem = (name: string) => menuItems().find(item => item.getAttribute("aria-label") === name)!;
const undoBar = () => container.querySelector<HTMLElement>('[data-slot="undo-bar"]')!;
const setBody = (value: string) => {
  compose();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(textarea(), value);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** Opens the named list and picks the option with that label. */
const choose = async (label: string, option: string) => {
  await act(async () => { document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(); });
  const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent?.trim() === option)!;
  await act(async () => {
    item.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    item.click();
  });
};
const setSearch = async (value: string) => {
  const input = await openSearch(document, "Search memory");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // A menu follows its trigger; jsdom has nothing to observe with.
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  store = [
    record("r-tabs", "Prefers tabs over spaces"),
    record("r-tz", "Works in IST", "fact"),
    {
      ...record("r-prop", "Deploys only on Fridays", "constraint"),
      status: "proposed",
      provenance: "model_proposal",
      confidenceBps: 8200,
      rationale: "Said twice in one chat",
    },
  ];
  chats = [];
  stories = {};
  memoryHandler = undefined;
  extractionSettings = { scopeKey: "account:local", mode: "remember" };
  vi.spyOn(bridgeApi, "listMemoryRecords").mockImplementation(async (scopeKey, status) => ({
    scopeKey,
    records: store.filter(item => item.status === (status ?? "active")),
  }));
  vi.spyOn(bridgeApi, "memoryProjects").mockResolvedValue({ projects: [] });
  vi.spyOn(bridgeApi, "memoryTopics").mockResolvedValue({ scopeKey: "account:local", topics: [], unsorted: [] });
  vi.spyOn(bridgeApi, "memoryCleanupSuggestions").mockResolvedValue({ scopeKey: "account:local", suggestions: [] });
  vi.spyOn(bridgeApi, "memorySources").mockImplementation(async () => ({ chats }));
  vi.spyOn(bridgeApi, "memoryStory").mockImplementation(async recordId => ({ recordId, chats: [], chatCount: 0, ...stories[recordId] }));
  vi.spyOn(bridgeApi, "newChatMemories").mockResolvedValue({ enabled: true, items: [], charsUsed: 0, charsMax: 4000, leftOut: 0 });
  vi.spyOn(bridgeApi, "getExtractionSettings").mockImplementation(async () => structuredClone(extractionSettings));
  maxRecords = 200;
  vi.spyOn(bridgeApi, "getConsolidationSettings").mockImplementation(async () => ({
    scopeKey: "account:local",
    mode: "off",
    maxRecords,
    heldRecords: store.filter(item => item.status === "active").length,
    allowRemoval: false,
    debounceSeconds: 600,
  }));
  vi.spyOn(bridgeApi, "updateExtractionSettings").mockImplementation(async mode => {
    extractionSettings = { ...extractionSettings, mode };
    return structuredClone(extractionSettings);
  });
  memoryModel = { resolved: { harness: "claude", model: "opus", source: "chat_default" }, skipped: [] };
  vi.spyOn(bridgeApi, "getMemoryModel").mockImplementation(async () => structuredClone(memoryModel));
  vi.spyOn(bridgeApi, "setMemoryModel").mockImplementation(async (harness, model) => {
    if (harness === "codex") throw new Error("codex cannot run memory jobs, which must be tool-free: no per-tool authority");
    memoryModel = harness && model
      ? { pinned: { harness, model }, resolved: { harness, model, source: "user" }, skipped: [] }
      : { resolved: { harness: "claude", model: "opus", source: "chat_default" }, skipped: [] };
    return structuredClone(memoryModel);
  });
  vi.spyOn(bridgeApi, "supersedeMemoryRecord").mockImplementation(async (recordId, newBody, newKind) => {
    const old = store.find(item => item.id === recordId && item.status === "active")!;
    old.status = "superseded";
    const replacement: MemoryRecord = {
      ...record(`r-edit-${store.length}`, newBody, newKind ?? old.kind),
      supersedes: old.id,
    };
    store = [replacement, ...store];
    memoryHandler?.({ scopeKey: "account:local" });
    return replacement;
  });
  vi.spyOn(bridgeApi, "approveMemoryRecord").mockImplementation(async recordId => {
    const found = store.find(item => item.id === recordId && item.status === "proposed")!;
    found.status = "active";
    memoryHandler?.({ scopeKey: "account:local" });
    return found;
  });
  vi.spyOn(bridgeApi, "rejectMemoryRecord").mockImplementation(async recordId => {
    const found = store.find(item => item.id === recordId && item.status === "proposed")!;
    found.status = "rejected";
    memoryHandler?.({ scopeKey: "account:local" });
    return found;
  });
  vi.spyOn(bridgeApi, "saveMemoryRecord").mockImplementation(async (body, kind) => {
    const saved = record(`r-${store.length}`, body, kind ?? "preference");
    store = [saved, ...store];
    memoryHandler?.({ scopeKey: "account:local" });
    return saved;
  });
  vi.spyOn(bridgeApi, "deleteMemoryRecord").mockImplementation(async recordId => {
    const found = store.find(item => item.id === recordId)!;
    found.status = "deleted";
    memoryHandler?.({ scopeKey: "account:local" });
    return found;
  });
  vi.spyOn(bridgeApi, "getMemoryCapabilities").mockResolvedValue({
    ledger: { exists: true, scopeKey: "account:local", maxBodyChars: 4000, kinds: ["preference", "fact", "decision", "constraint"] },
    providerNative: [{ harness: "claude", command: "memory", description: "Edit CLAUDE.md memory files" }],
  });
  vi.spyOn(bridgeApi, "onMemoryChanged").mockImplementation(async handler => {
    memoryHandler = handler;
    return () => { memoryHandler = undefined; };
  });
  const noDaily = Array<number>(14).fill(0);
  vi.spyOn(bridgeApi, "memoryRecallStats").mockResolvedValue({
    perRecord: [
      { id: "r-tabs", recalls: 3, lastRecalledDay: 12, inPacketRatio: 0.75, daily: [...noDaily] },
      { id: "r-tz", recalls: 0, lastRecalledDay: -1, inPacketRatio: 0, daily: [...noDaily] },
    ],
    injectionsPerDay: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 0, 4],
    budgetCharsUsed: 1234,
    budgetCharsMax: 4000,
    packets: 7,
    packetsWithMemories: 6,
    activeRecords: 2,
    recalledRecords: 1,
    byKind: [{ kind: "preference", active: 1, recalled: 1, recalls: 3 }, { kind: "fact", active: 1, recalled: 0, recalls: 0 }],
    exclusions: [{ code: "over_budget", count: 2 }],
  });
  vi.spyOn(bridgeApi, "memoryActivityLog").mockResolvedValue([
    { source: "consolidation", status: "completed", applied: 3, refused: 1, detail: "merged two notes", at: new Date().toISOString() },
    { source: "extraction", status: "failed", applied: 0, refused: 0, detail: "the harness ended before answering", at: new Date().toISOString() },
  ]);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("MemoryDialog", () => {
  it("lists memories under the chat each came from, the newest chat first", async () => {
    chats = [
      { sessionId: "c-old", title: "Set up the project", at: "2026-08-01T00:00:00Z" },
      { sessionId: "c-new", title: "Fix the export", at: "2026-08-22T00:00:00Z" },
    ];
    store.push(
      { ...record("r-a", "Exports write Parquet", "decision"), provenance: "model_proposal", sourceSessionId: "c-new" },
      { ...record("r-b", "Uses two-space indents"), provenance: "model_proposal", sourceSessionId: "c-old" },
      { ...record("r-c", "Reviews on Mondays"), provenance: "model_proposal", sourceSessionId: "c-gone" },
    );
    mount();
    await flush();
    const groups = [...container.querySelectorAll("section[aria-label]")].map(group => group.getAttribute("aria-label"));
    expect(groups).toEqual(["Fix the export", "Added by you", "Set up the project", "From earlier chats"]);
    expect(container.querySelector('[aria-label="Fix the export"]')!.textContent).toContain("Exports write Parquet");
    expect(container.querySelector('[aria-label="Added by you"]')!.textContent).toContain("Works in IST");
  });

  it("opens a memory onto what was said and the chats that knew it since", async () => {
    stories["r-tabs"] = {
      said: "tabs please, never spaces",
      source: { sessionId: "c-1", title: "Format the parser", at: "2026-08-20T00:00:00Z" },
      chats: ["c-2", "c-3", "c-4", "c-5"].map((sessionId, index) => ({ sessionId, title: `Later chat ${index + 1}`, at: "2026-08-23T00:00:00Z" })),
      chatCount: 9,
    };
    const onOpenChat = vi.fn();
    mount({ canOpenChat: id => id === "c-2", onOpenChat });
    await flush();
    const title = () => memoryRow("Prefers tabs over spaces").querySelector("button[aria-expanded]")!;
    const closed = title().textContent;
    const row = await openMemory("Prefers tabs over spaces");
    expect(title().getAttribute("aria-expanded")).toBe("true");
    expect(title().textContent, "opening never changes the row's own words").toBe(closed);
    expect(row.querySelector("q")?.textContent).toBe("tabs please, never spaces");
    expect(row.textContent).toContain("You said, ");
    expect(row.textContent).toContain("in Format the parser");
    expect(row.textContent).toContain("9 later chats already knew it");
    expect(row.textContent).not.toContain("Later chat 4");
    click([...row.querySelectorAll("button")].find(button => button.textContent === "and 6 more")!);
    expect(row.textContent).toContain("Later chat 4");
    expect(row.textContent).toContain("and 5 older chats");
    // Only a chat that is still there is a link.
    expect([...row.querySelectorAll("button")].some(button => button.textContent === "Later chat 2")).toBe(false);
    click([...row.querySelectorAll("button")].find(button => button.textContent === "Later chat 1")!);
    expect(onOpenChat).toHaveBeenCalledWith("c-2");
    click(title());
    expect(row.querySelector("[data-memory-detail]")).toBeNull();
  });

  it("opens one memory at a time and reads each story once", async () => {
    mount();
    await flush();
    await openMemory("Prefers tabs over spaces");
    await openMemory("Works in IST");
    expect(memoryRow("Prefers tabs over spaces").querySelector("[data-memory-detail]")).toBeNull();
    await openMemory("Prefers tabs over spaces");
    expect(vi.mocked(bridgeApi.memoryStory).mock.calls.map(([id]) => id)).toEqual(["r-tabs", "r-tz"]);
    expect(memoryRow("Prefers tabs over spaces").textContent).toContain("No later chat has been given this yet");
  });

  it("says so when a story cannot be read, and the memory still opens", async () => {
    vi.mocked(bridgeApi.memoryStory).mockRejectedValue(new Error("no"));
    const onError = vi.fn();
    mount({ onError });
    await flush();
    const row = await openMemory("Works in IST");
    expect(row.textContent).toContain("Couldn't check which chats knew it");
    expect(onError).not.toHaveBeenCalled();
  });

  it("shows a loading skeleton, not an empty list, until pins arrive", async () => {
    const releases: Array<() => void> = [];
    vi.spyOn(bridgeApi, "listMemoryRecords").mockImplementation(
      () => new Promise(resolve => { releases.push(() => resolve({ scopeKey: "account:local", records: [] })); }),
    );
    mount();
    expect(document.querySelector('[data-testid="memory-loading"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Nothing remembered yet");
    await act(async () => { releases.forEach(release => release()); });
    await flush();
    expect(document.querySelector('[data-testid="memory-loading"]')).toBeNull();
    expect(container.textContent).toContain("Nothing remembered yet");
  });

  it("fills the main canvas like Projects, not a floating overlay", async () => {
    mount();
    await flush();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const page = container.firstElementChild as HTMLElement;
    expect(page.className).toContain("h-full");
    expect(page.className).not.toContain("fixed");
    expect(page.className).not.toContain("inset-0");
    expect(page.className).not.toContain("bg-scrim");
    // The shared app page: its toolbar names the app, and its column scrolls.
    expect(container.querySelector("header")?.textContent).toContain("Memory");
    expect(container.querySelector(".overflow-y-auto .max-w-page-wide")).not.toBeNull();
    expect(container.querySelector("h1")?.textContent).toBe("Memory");
  });

  it("sorts the sections into groups, with what waits counted on the tab", async () => {
    vi.mocked(bridgeApi.memoryTopics).mockResolvedValue({ scopeKey: "account:local", unsorted: [], topics: [{ id: "t1", name: "How you work", summary: "Time and habits.", records: [{ id: "r-tz", body: "Works in IST", kind: "fact", status: "active" }] }] });
    mount();
    await flush();
    expect(tab("Memories").textContent).toContain("1");
    expect(section("Learned from chats").textContent).toContain("2");
    expect(section("Learned from chats").getAttribute("aria-current")).toBe("page");
    expect(document.querySelector('nav [role="group"][aria-label="About you"]')!.textContent).toContain("How you work");
    click(section("How you work"));
    expect(section("How you work").getAttribute("aria-current")).toBe("page");
    expect(container.textContent).toContain("Time and habits.");
    expect(memoryRow("Works in IST")).toBeDefined();
    expect(memoryRow("Prefers tabs over spaces")).toBeUndefined();
  });

  it("shows exactly what a new chat gets, and turns memory back on", async () => {
    vi.mocked(bridgeApi.newChatMemories).mockResolvedValue({ enabled: true, items: [{ recordId: "r-tz", kind: "fact", body: "Works in IST" }] as never, charsUsed: 1000, charsMax: 4000, leftOut: 1 });
    mount();
    await flush();
    click(section("New chats know"));
    expect(container.textContent).toContain("Every new chat gets these 1 of your 2 memories");
    expect(container.textContent).toContain("1,000 of 4,000 characters. 1 memory did not fit");
    expect(document.querySelector('[role="meter"][aria-label="Room used in a new chat"]')!.getAttribute("aria-valuenow")).toBe("25");
    expect(memoryRow("Works in IST")).toBeDefined();
    expect(memoryRow("Prefers tabs over spaces")).toBeUndefined();

    vi.mocked(bridgeApi.newChatMemories).mockResolvedValue({ enabled: false, items: [], charsUsed: 0, charsMax: 4000, leftOut: 0 });
    const turnOn = vi.spyOn(bridgeApi, "setMemoryInjection").mockResolvedValue({ scopeKey: "account:local", enabled: true });
    act(() => memoryHandler?.({ scopeKey: "account:local" }));
    await flush();
    click(buttonNamed("Turn on")!);
    await flush();
    expect(turnOn).toHaveBeenCalledWith(true);
  });

  it("the type filter narrows the list client-side, and All types clears it", async () => {
    mount();
    await flush();
    await chooseMenuItem(document, "Filter by type", "Facts");
    expect(container.textContent).toContain("Works in IST");
    expect(container.textContent).not.toContain("Prefers tabs over spaces");
    await chooseMenuItem(document, "Filter by type", "All types");
    expect(container.textContent).toContain("Prefers tabs over spaces");
  });

  it("search covers saved and waiting memories, and clearing restores the list", async () => {
    mount();
    await flush();
    await setSearch("ist");
    expect(container.textContent).toContain("Works in IST");
    expect(container.textContent).not.toContain("Prefers tabs over spaces");
    await setSearch("fridays");
    expect(memoryRow("Deploys only on Fridays")).toBeDefined();
    await setSearch("zzz-no-match");
    expect(container.textContent).toContain("No memories match your search");
    await setSearch("");
    expect(container.textContent).toContain("Prefers tabs over spaces");
  });

  it("shows how often each memory was used", async () => {
    mount();
    await flush();
    expect(memoryRow("Prefers tabs over spaces").textContent).toContain("used 3 times in 14 days");
    expect(memoryRow("Works in IST").textContent).not.toContain("used");
  });

  it("Activity shows chat starts per day, what is used most and what was left out", async () => {
    mount();
    await flush();
    click(tab("Activity"));
    expect(container.textContent).toContain("Chats started with memory 6 times");
    expect(container.textContent).toContain("out of 7 starts. Today: 4.");
    const bars = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Chat starts per day"] button')];
    expect(bars).toHaveLength(14);
    click(bars[11]);
    expect(bars[11].getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toMatch(/: 2\./);
    expect(container.querySelector('[aria-label="Used most"]')!.textContent).toContain("Prefers tabs over spaces3 times");
    expect(container.querySelector('[aria-label="By type"]')!.textContent).toContain("1 of 2 used");
    expect(container.querySelector('[aria-label="Left out of a chat"]')!.textContent).toContain("Did not fit, because the chat's room was full2 times");
    expect(container.textContent).toContain("It can't tell whether it helped.");
  });

  it("a memory picked in Activity opens in Memories", async () => {
    mount();
    await flush();
    click(tab("Activity"));
    click(container.querySelector('[aria-label="Used most"] button')!);
    await flush();
    expect(memoryRow("Prefers tabs over spaces").querySelector("[data-memory-detail]")).not.toBeNull();
  });

  it("the summary only reads until the person asks for one", async () => {
    const insights = vi.spyOn(bridgeApi, "memoryInsights").mockImplementation(async refresh => refresh
      ? {
        status: "ready", generatedAt: new Date().toISOString(), harness: "claude", model: "m",
        report: {
          headline: "Preferences carry the load", summary: "One of two memories reached a prompt.",
          highlights: [{ title: "Idle fact", detail: "Works in IST was never recalled.", tone: "watch" }],
          themes: [{ label: "Workflow", share: 1 }], recommendations: ["Retire the idle fact."],
          stats: { perRecord: [], injectionsPerDay: Array<number>(14).fill(0), budgetCharsUsed: 0, budgetCharsMax: 4000, packets: 7, packetsWithMemories: 6, activeRecords: 2, recalledRecords: 1, byKind: [], exclusions: [] },
          memoriesAnalysed: 2,
        },
      }
      : { status: "empty" });
    mount();
    await flush();
    click(tab("Activity"));
    click(section("Summary"));
    await flush();
    expect(insights).toHaveBeenCalledTimes(1);
    expect(insights).toHaveBeenLastCalledWith(false);
    expect(container.textContent).toContain("The text goes only to the agent you already use");
    click(buttonNamed("Write my summary")!);
    await flush();
    expect(insights).toHaveBeenLastCalledWith(true);
    expect(container.textContent).toContain("Preferences carry the load");
    expect(container.textContent).toContain("Retire the idle fact.");
    expect(container.textContent).toContain("50%");
    expect(container.textContent).toContain("6 of 7");
  });

  it("saving goes through the api and the new memory is open on the list", async () => {
    mount();
    await flush();
    setBody("Always run bun run check first");
    click(buttonNamed("Save")!);
    await flush();
    expect(bridgeApi.saveMemoryRecord).toHaveBeenCalledWith("Always run bun run check first", "preference", undefined);
    expect(memoryRow("Always run bun run check first").querySelector("[data-memory-detail]")).not.toBeNull();
    // Saved, so the form goes away; opening it again starts empty.
    expect(textarea()).toBeNull();
    compose();
    expect(textarea().value).toBe("");
  });

  it("accepts a body the ledger would accept, whatever JS length says", async () => {
    mount();
    await flush();
    setBody("😀".repeat(2001));
    expect(document.body.textContent).toContain("2001 / 4000");
    expect(buttonNamed("Save")!.disabled).toBe(false);
  });

  it("refuses over the cap with a visible count instead of clipping", async () => {
    mount();
    await flush();
    setBody("x".repeat(4001));
    expect(document.body.textContent).toContain("4001 / 4000");
    expect(buttonNamed("Save")!.disabled).toBe(true);
    click(buttonNamed("Save")!);
    await flush();
    expect(bridgeApi.saveMemoryRecord).not.toHaveBeenCalled();
  });

  it("forgets at once on screen, sends it when the time to undo is up, and undo sends nothing", async () => {
    mount();
    await flush();
    click(await inMemory("Prefers tabs over spaces", "Forget"));
    expect(memoryRow("Prefers tabs over spaces")).toBeUndefined();
    expect(section("Learned from chats").textContent).toContain("1");
    expect(undoBar().textContent).toContain("Forgotten. No new chat gets it.");
    click([...undoBar().querySelectorAll("button")].find(button => button.textContent === "Undo")!);
    await settleUndo();
    expect(bridgeApi.deleteMemoryRecord).not.toHaveBeenCalled();
    expect(memoryRow("Prefers tabs over spaces")).toBeDefined();

    click(await inMemory("Prefers tabs over spaces", "Forget"));
    await settleUndo();
    expect(bridgeApi.deleteMemoryRecord).toHaveBeenCalledWith("r-tabs");
    expect(memoryRow("Prefers tabs over spaces")).toBeUndefined();
  });

  it("brings a memory back when forgetting it is refused", async () => {
    vi.mocked(bridgeApi.deleteMemoryRecord).mockRejectedValue(new Error("no"));
    const onError = vi.fn();
    mount({ onError });
    await flush();
    click(await inMemory("Works in IST", "Forget"));
    await settleUndo();
    expect(onError).toHaveBeenCalled();
    expect(memoryRow("Works in IST")).toBeDefined();
  });

  it("a slow earlier read cannot clobber a newer one", async () => {
    let releaseSlow!: () => void;
    const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
    vi.spyOn(bridgeApi, "listMemoryRecords")
      .mockImplementationOnce(async () => {
        await slow;
        return { scopeKey: "account:local", records: [record("r-stale", "Stale view")] };
      })
      .mockImplementation(async () => ({ scopeKey: "account:local", records: [record("r-fresh", "Fresh view")] }));
    mount();
    await flush();
    act(() => { memoryHandler?.({ scopeKey: "account:local" }); });
    await flush();
    expect(container.textContent).toContain("Fresh view");
    releaseSlow();
    await flush();
    expect(container.textContent).toContain("Fresh view");
    expect(container.textContent).not.toContain("Stale view");
  });

  it("a slow failing read cannot toast over a newer one", async () => {
    let failSlow!: (error: Error) => void;
    const slow = new Promise<never>((_, reject) => { failSlow = reject; });
    vi.spyOn(bridgeApi, "listMemoryRecords")
      .mockImplementationOnce(() => slow)
      .mockImplementation(async () => ({ scopeKey: "account:local", records: [record("r-fresh", "Fresh view")] }));
    const onError = vi.fn();
    mount({ onError });
    await flush();
    act(() => { memoryHandler?.({ scopeKey: "account:local" }); });
    await flush();
    expect(container.textContent).toContain("Fresh view");
    failSlow(new Error("the stale read failed"));
    await flush();
    expect(onError).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Fresh view");
  });

  it("opens pre-filled from an oversize remember and issues no save", async () => {
    mount({ initialBody: "y".repeat(4001) });
    await flush();
    expect(textarea().value).toBe("y".repeat(4001));
    expect(buttonNamed("Save")!.disabled).toBe(true);
    expect(bridgeApi.saveMemoryRecord).not.toHaveBeenCalled();
  });

  it("a closed dialog keeps no state", async () => {
    mount();
    await flush();
    setBody("draft that must not survive");
    act(() => {
      root.render(<MemoryDialog open={false} onClose={() => {}} onError={() => {}} />);
    });
    mount();
    await flush();
    expect(textarea()).toBeNull();
    compose();
    expect(textarea().value).toBe("");
  });
});

describe("MemoryDialog edit", () => {
  const editText = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Memory text"]')!;

  it("edits in place: save writes a replacement, never a new memory, and the row stays open", async () => {
    mount();
    await flush();
    click(await inMemory("Prefers tabs over spaces", "Edit"));
    expect(editText().value).toBe("Prefers tabs over spaces");
    expect(buttonNamed("Save")!.disabled, "nothing changed yet").toBe(true);
    setBody("Prefers spaces after all");
    click(buttonNamed("Save")!);
    await flush();
    expect(bridgeApi.supersedeMemoryRecord).toHaveBeenCalledWith("r-tabs", "Prefers spaces after all", "preference");
    expect(bridgeApi.saveMemoryRecord).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Prefers tabs over spaces");
    expect(editText()).toBeNull();
    expect(memoryRow("Prefers spaces after all").querySelector("[data-memory-detail]")!.textContent).toContain("Replaced an earlier version");
  });

  it("cancelling an edit writes nothing, and Escape leaves the edit, not the screen", async () => {
    const onClose = vi.fn();
    mount({ onClose });
    await flush();
    click(await inMemory("Prefers tabs over spaces", "Edit"));
    click(buttonNamed("Cancel")!);
    expect(editText()).toBeNull();
    click(await inMemory("Prefers tabs over spaces", "Edit"));
    act(() => { editText().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(editText()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(bridgeApi.supersedeMemoryRecord).not.toHaveBeenCalled();
  });

  it("an extracted memory is labeled honestly; what the person wrote is not", async () => {
    store.push(
      { ...record("r-approved", "Ships behind a flag", "decision"), provenance: "model_proposal", confidenceBps: 7600, rationale: "[m-12] Settled in the release chat" },
      { ...record("r-agent", "Keeps the main checkout on main", "fact"), provenance: "agent_proposal" },
    );
    mount();
    await flush();
    const extracted = await openMemory("Ships behind a flag");
    expect(extracted.textContent).toContain("Picked up from a chat");
    expect(extracted.textContent).toContain("76% sure");
    expect(extracted.textContent).toContain("Settled in the release chat");
    expect(extracted.textContent).not.toContain("m-12");
    expect((await openMemory("Keeps the main checkout on main")).textContent).toContain("An agent suggested it");
    const explicit = await openMemory("Works in IST");
    expect(explicit.textContent).toContain("You added this yourself");
    expect(explicit.textContent).not.toContain("% sure");
  });
});

describe("Memory settings", () => {
  const openSettings = async (overrides: Partial<Parameters<typeof MemoryDialog>[0]> = {}) => {
    mount(overrides);
    await flush();
    click(tab("Settings"));
  };

  it("reads whether new chats use memory and writes the change", async () => {
    let enabled = true;
    vi.spyOn(bridgeApi, "getMemoryInjection").mockImplementation(async () => ({ scopeKey: "account:local", enabled }));
    vi.spyOn(bridgeApi, "setMemoryInjection").mockImplementation(async next => {
      enabled = next;
      return { scopeKey: "account:local", enabled };
    });
    await openSettings();
    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use memory in new chats"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    act(() => { toggle.click(); });
    await flush();
    expect(bridgeApi.setMemoryInjection).toHaveBeenCalledWith(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("names each agent's own memory as staying with it", async () => {
    await openSettings();
    expect(container.textContent).toContain("Agents' own memory");
    expect(container.textContent).toContain("/memory");
    expect(container.textContent).toContain("It stays with that agent.");
  });

  it("explains the mode that is on, and changing it sends only the mode", async () => {
    const onError = vi.fn();
    await openSettings({ onError });
    expect(container.textContent).toContain("Nothing is saved unless you ask");
    const mode = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="When a chat goes quiet"] button')].find(button => button.textContent === name)!;
    await act(async () => { mode("Automatic").click(); });
    await flush();
    expect(onError).not.toHaveBeenCalled();
    expect(bridgeApi.updateExtractionSettings).toHaveBeenCalledWith("auto_apply");
    expect(container.textContent).toContain("only what cites your own words");
    expect(container.textContent).toContain("You can undo each one. The rest wait for you.");
  });

  const memoryAdapters: AdapterDescriptor[] = [
    {
      id: "claude", label: "Claude", available: true, authState: "signed_in", version: "test", unavailableReason: null, capabilities: [],
      models: [{ id: "opus", label: "Claude Opus", tier: "strong", defaultForTier: true }, { id: "haiku", label: "Claude Haiku", tier: "fast", defaultForTier: true }],
      defaultModel: "opus",
    },
    {
      id: "codex", label: "Codex", available: true, authState: "signed_in", version: "test", unavailableReason: null, capabilities: [],
      models: [{ id: "gpt-5.6-luna", label: "GPT Luna", tier: "standard", defaultForTier: true }],
      defaultModel: "gpt-5.6-luna",
    },
  ];
  // Option labels for the ids these tests pick, as the Choice lists show them.
  const optionLabel: Record<string, string> = { "": "", claude: "Claude", codex: "Codex", opus: "Claude Opus", haiku: "Claude Haiku", "gpt-5.6-luna": "GPT Luna" };
  const pick = (label: string, value: string) =>
    choose(label, value === "" ? (label === "Memory harness" ? "My new-chat model" : "Choose a model") : optionLabel[value]);
  /** What a Choice trigger shows. */
  const pickerValue = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.textContent?.trim();
  const sourceLine = () => container.querySelector('[data-testid="memory-model-source"]')?.textContent;

  it("says what every memory job runs on and why", async () => {
    await openSettings({ adapters: memoryAdapters });
    expect(container.textContent).toContain("Reads your chats and does the nightly clean-up.");
    expect(sourceLine()).toBe("Using Claude Opus, your new-chat model.");
    expect(pickerValue("Memory harness")).toBe("My new-chat model");
    expect(byLabel("Memory model"), "no model list until an agent is picked").toBeNull();
  });

  it("a skipped choice is shown with its reason", async () => {
    memoryModel = {
      resolved: { harness: "claude", model: "opus", source: "standard" },
      skipped: [{ harness: "codex", model: "gpt-5.6-luna", source: "chat_default", reason: "the app-server protocol has no per-tool authority" }],
    };
    mount({ adapters: memoryAdapters });
    await flush();
    click(tab("Settings"));
    expect(sourceLine()).toBe("Using Claude Opus, Bridge's standard choice.");
    expect(container.textContent).toContain("Skipped GPT Luna, your new-chat model: the app-server protocol has no per-tool authority.");
  });

  it("picking a model saves the pin once, and the new-chat option clears it", async () => {
    const onError = vi.fn();
    mount({ onError, adapters: memoryAdapters });
    await flush();
    click(tab("Settings"));
    await pick("Memory harness", "claude");
    await flush();
    expect(bridgeApi.setMemoryModel).not.toHaveBeenCalled();
    await pick("Memory model", "haiku");
    await flush();
    expect(bridgeApi.setMemoryModel).toHaveBeenCalledTimes(1);
    expect(bridgeApi.setMemoryModel).toHaveBeenCalledWith("claude", "haiku");
    expect(sourceLine()).toBe("Using Claude Haiku, your pick.");

    await pick("Memory harness", "");
    await flush();
    expect(bridgeApi.setMemoryModel).toHaveBeenLastCalledWith();
    expect(sourceLine()).toBe("Using Claude Opus, your new-chat model.");
    expect(onError).not.toHaveBeenCalled();
  });

  it("a harness that cannot run tool-free is refused and the pickers reset", async () => {
    const onError = vi.fn();
    mount({ onError, adapters: memoryAdapters });
    await flush();
    click(tab("Settings"));
    await pick("Memory harness", "codex");
    await pick("Memory model", "gpt-5.6-luna");
    await flush();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("tool-free"));
    expect(pickerValue("Memory harness")).toBe("My new-chat model");
    expect(sourceLine()).toBe("Using Claude Opus, your new-chat model.");
  });

  it("the pickers follow a pin changed or cleared elsewhere", async () => {
    memoryModel = { pinned: { harness: "claude", model: "haiku" }, resolved: { harness: "claude", model: "haiku", source: "user" }, skipped: [] };
    mount({ adapters: memoryAdapters });
    await flush();
    click(tab("Settings"));
    expect([pickerValue("Memory harness"), pickerValue("Memory model")]).toEqual(["Claude", "Claude Haiku"]);

    // Changed through the settings tool in another chat.
    memoryModel = { pinned: { harness: "claude", model: "opus" }, resolved: { harness: "claude", model: "opus", source: "user" }, skipped: [] };
    await act(async () => { memoryHandler?.({ scopeKey: "account:local" }); });
    await flush();
    expect(sourceLine()).toBe("Using Claude Opus, your pick.");
    expect([pickerValue("Memory harness"), pickerValue("Memory model")]).toEqual(["Claude", "Claude Opus"]);

    // Cleared elsewhere: back to the new-chat model.
    memoryModel = { resolved: { harness: "claude", model: "opus", source: "chat_default" }, skipped: [] };
    await act(async () => { memoryHandler?.({ scopeKey: "account:local" }); });
    await flush();
    expect(pickerValue("Memory harness")).toBe("My new-chat model");
    expect(byLabel("Memory model")).toBeNull();
  });

  it("a harness picked without a model stays a local draft until a model is chosen", async () => {
    memoryModel = { pinned: { harness: "claude", model: "haiku" }, resolved: { harness: "claude", model: "haiku", source: "user" }, skipped: [] };
    mount({ adapters: memoryAdapters });
    await flush();
    click(tab("Settings"));
    await pick("Memory harness", "codex");
    await flush();
    expect([pickerValue("Memory harness"), pickerValue("Memory model")]).toEqual(["Codex", "Choose a model"]);
    await act(async () => { memoryHandler?.({ scopeKey: "account:local" }); });
    await flush();
    expect(pickerValue("Memory harness"), "an unrelated reload keeps the draft").toBe("Codex");
    expect(sourceLine(), "the stored pin is still what runs").toBe("Using Claude Haiku, your pick.");
    expect(bridgeApi.setMemoryModel).not.toHaveBeenCalled();
  });

  it("a read that started before a memory-model write cannot undo it", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const list = vi.mocked(bridgeApi.listMemoryRecords).getMockImplementation()!;
    let first = true;
    vi.mocked(bridgeApi.listMemoryRecords).mockImplementation(async (...args) => {
      if (first) { first = false; await held; }
      return list(...args);
    });
    mount({ adapters: memoryAdapters });
    await flush();
    click(tab("Settings"));
    await pick("Memory harness", "claude");
    await pick("Memory model", "haiku");
    await flush();
    expect(sourceLine()).toBe("Using Claude Haiku, your pick.");

    // The first read captured the unpinned model before the write.
    await act(async () => { release(); });
    await flush();
    expect(sourceLine()).toBe("Using Claude Haiku, your pick.");
    expect([pickerValue("Memory harness"), pickerValue("Memory model")]).toEqual(["Claude", "Claude Haiku"]);

    await pick("Memory harness", "");
    await flush();
    expect(bridgeApi.setMemoryModel).toHaveBeenLastCalledWith();
    expect(memoryModel.pinned, "the clear reached the store").toBeUndefined();
  });

  it("shows the last reading: what it found, what was known and what it cost", async () => {
    extractionSettings = {
      scopeKey: "account:local",
      mode: "propose",
      lastRun: { status: "completed", proposalCount: 1, knownCount: 3, observedTokens: 420, spendMicrousd: 1700, updatedAt: "2026-08-21T00:00:00Z" },
    };
    await openSettings();
    expect(container.textContent).toContain("Last reading");
    expect(container.textContent).toContain("Found 1 new memory, 3 already known. 420 tokens, $0.0017.");
  });

  it("switches the nightly clean-up on", async () => {
    const update = vi.spyOn(bridgeApi, "updateConsolidationSettings").mockImplementation(async mode => ({
      scopeKey: "account:local", mode, maxRecords: 200, heldRecords: 2, allowRemoval: false, debounceSeconds: 600, dreamHour: 3,
    }));
    await openSettings();
    const nightly = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Clean up every night"]')!;
    expect(nightly.getAttribute("aria-checked")).toBe("false");
    await act(async () => { nightly.click(); });
    await flush();
    expect(update).toHaveBeenCalledWith("propose");
    expect(nightly.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Waiting for you", () => {
  const openWaiting = async (overrides: Partial<Parameters<typeof MemoryDialog>[0]> = {}) => {
    mount(overrides);
    await flush();
    click(section("Waiting for you"));
    await flush();
  };

  it("asks about each one, with how sure Bridge is and why", async () => {
    await openWaiting();
    expect(container.textContent).toContain("Should Bridge remember these?");
    expect(memoryRow("Deploys only on Fridays").textContent).toContain("82% sure");
    const row = await openMemory("Deploys only on Fridays");
    expect(row.textContent).toContain("Said twice in one chat");
    expect(row.textContent).toContain("No chat knows it until you say yes");
  });

  it("Remember saves it and the row leaves", async () => {
    await openWaiting();
    click(byLabel("Remember: Deploys only on Fridays"));
    await flush();
    expect(bridgeApi.approveMemoryRecord).toHaveBeenCalledWith("r-prop");
    expect(container.textContent).toContain("You have answered everything.");
    click(section("Learned from chats"));
    expect(memoryRow("Deploys only on Fridays")).toBeDefined();
  });

  it("No can be taken back until its time is up, and saves nothing", async () => {
    await openWaiting();
    click(byLabel("No: Deploys only on Fridays"));
    expect(memoryRow("Deploys only on Fridays")).toBeUndefined();
    click([...undoBar().querySelectorAll("button")].find(button => button.textContent === "Undo")!);
    expect(memoryRow("Deploys only on Fridays")).toBeDefined();
    expect(bridgeApi.rejectMemoryRecord).not.toHaveBeenCalled();
    click(byLabel("No: Deploys only on Fridays"));
    await settleUndo();
    expect(bridgeApi.rejectMemoryRecord).toHaveBeenCalledWith("r-prop");
    click(section("Learned from chats"));
    expect(memoryRow("Deploys only on Fridays")).toBeUndefined();
  });

  it("one that updates a memory names what it replaces", async () => {
    store.push({ ...record("r-update", "Prefers spaces over tabs", "preference"), status: "proposed", provenance: "model_proposal", supersedes: "r-tabs" });
    store.push({ ...record("r-orphan", "Lives in Berlin", "fact"), status: "proposed", provenance: "agent_proposal", supersedes: "r-gone" });
    await openWaiting();
    expect(memoryRow("Prefers spaces over tabs").textContent).toContain("updates one you have");
    expect(memoryRow("Lives in Berlin").textContent).toContain("suggested by an agent");
    expect((await openMemory("Prefers spaces over tabs")).textContent).toContain("Replaces: Prefers tabs over spaces");
    expect((await openMemory("Lives in Berlin")).textContent).toContain("Replaces an earlier version");
  });
});

describe("a memory's text", () => {
  it("is measured as the ledger measures it: trimmed, in code points", () => {
    // The ledger trims and counts chars; JS .length counts UTF-16 units, so
    // an emoji scored two and trailing whitespace scored at all.
    expect(bodyLength("😀".repeat(2001))).toBe(2001);
    expect(bodyLength(`${"x".repeat(4000)}   \n`)).toBe(4000);
  });

  it("is one line as a title, cut between words, with the whole text left for the open row", () => {
    expect(rowTitle("  Two\n lines ")).toEqual({ title: "Two lines", cut: true });
    expect(rowTitle("Short")).toEqual({ title: "Short", cut: false });
    const long = rowTitle("word ".repeat(80));
    expect(long.cut).toBe(true);
    expect(long.title.endsWith("word…")).toBe(true);
    expect(long.title.length).toBeLessThanOrEqual(221);
  });

  it("groups under its chat, and one whose chat is gone goes last", () => {
    const sources = new Map([["c", { sessionId: "c", title: "Chat", at: "2026-08-01T00:00:00Z" }]]);
    const groups = groupBySource([{ ...record("a", "a"), sourceSessionId: "gone" }, record("b", "b"), { ...record("d", "d"), sourceSessionId: "c" }], sources);
    expect(groups.map(group => group.title)).toEqual(["Added by you", "Chat", "From earlier chats"]);
  });
});

describe("memory hardening", () => {
  it("says memory is full counting saved memories only", async () => {
    maxRecords = 2;
    mount();
    await flush();
    const banner = [...container.querySelectorAll('[role="status"]')].find(node => node.textContent?.includes("Memory is full"));
    expect(banner?.textContent).toContain("Bridge holds 2 of 2 memories");
  });

  it("shows no banner while the scope has room", async () => {
    mount();
    await flush();
    expect(container.textContent).not.toContain("Memory is full");
  });

  it("opens a reply as a draft to cut down and never saves it on its own", async () => {
    mount({ initialBody: "Here's what I did. CI is green. Also, never push to main." });
    await flush();
    expect(textarea().value).toContain("Here's what I did.");
    expect(document.body.textContent).toContain("Cut it down to the one rule or fact worth keeping");
    expect(bridgeApi.saveMemoryRecord).not.toHaveBeenCalled();
    setBody("Never push to main.");
    click(buttonNamed("Save")!);
    await flush();
    expect(bridgeApi.saveMemoryRecord).toHaveBeenCalledWith("Never push to main.", "preference", undefined);
  });
});

// Lists page in core; the screen reads them whole, so counts, search and "all"
// mean every memory. One call answers up to 200.
describe("many memories", () => {
  // Each proposal is a minute older than the one before, so core's order
  // (newest change first) is index order.
  const minutesAgo = (minutes: number) => new Date(Date.UTC(2026, 10, 20) - minutes * 60_000).toISOString();
  const proposal = (index: number, updatedAt = minutesAgo(index)): MemoryRecord => ({
    ...record(`q-${String(index).padStart(3, "0")}`, `Proposal number ${index}`, "fact"),
    status: "proposed",
    provenance: "model_proposal",
    updatedAt,
  });
  const pageCursorsOf: string[] = [];
  const pagedList = () => vi.spyOn(bridgeApi, "listMemoryRecords").mockImplementation(async (scopeKey, status, page = {}) => {
    if (page.cursor) pageCursorsOf.push(page.cursor);
    // Core's order: newest change first, ties by id, both descending.
    const matching = store
      .filter(item => item.status === (status ?? "active"))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    const start = page.cursor ? Number(page.cursor) : 0;
    const end = start + 50;
    return {
      scopeKey,
      records: matching.slice(start, end),
      total: matching.length,
      ...(end < matching.length ? { nextCursor: String(end) } : {}),
    };
  });
  const waitingRows = () => container.querySelectorAll('button[aria-label^="Remember: "]');

  beforeEach(() => {
    pageCursorsOf.length = 0;
    store = store.filter(item => item.status === "active");
    pagedList();
    vi.spyOn(bridgeApi, "reviewMemoryRecords").mockImplementation(async (approve, reject) => {
      for (const id of approve) store.find(item => item.id === id)!.status = "active";
      for (const id of reject) store.find(item => item.id === id)!.status = "rejected";
      memoryHandler?.({ scopeKey: "account:local" });
      return { scopeKey: "account:local", approved: approve, rejected: reject, refused: [] };
    });
  });

  it("reads every page: the count, the list and the answer cover all of them", async () => {
    store.push(...Array.from({ length: 238 }, (_, index) => proposal(index)));
    mount();
    await flush();
    await flush();
    expect(tab("Memories").textContent).toContain("238");
    click(section("Waiting for you"));
    expect(waitingRows()).toHaveLength(238);
    await chooseMenuItem(document, "Answer all", "Remember all 238");
    await flush();
    const calls = vi.mocked(bridgeApi.reviewMemoryRecords).mock.calls;
    expect(calls.map(([approve, reject]) => [approve.length, reject.length])).toEqual([[200, 0], [38, 0]]);
    expect(new Set(calls.flatMap(([approve]) => approve)).size).toBe(238);
    expect(container.textContent).toContain("You have answered everything.");
  });

  it("saying no to all waits for the undo, then sends one call", async () => {
    store.push(proposal(1), proposal(2), proposal(3));
    mount();
    await flush();
    click(section("Waiting for you"));
    await chooseMenuItem(document, "Answer all", "Say no to all 3");
    expect(waitingRows()).toHaveLength(0);
    expect(undoBar().textContent).toContain("Bridge won't keep these 3");
    expect(bridgeApi.reviewMemoryRecords).not.toHaveBeenCalled();
    await settleUndo();
    expect(bridgeApi.reviewMemoryRecords).toHaveBeenCalledTimes(1);
    expect(bridgeApi.reviewMemoryRecords).toHaveBeenCalledWith([], ["q-001", "q-002", "q-003"]);
  });

  it("says which answers were refused and shows those again", async () => {
    store.push(proposal(1), proposal(2));
    vi.mocked(bridgeApi.reviewMemoryRecords).mockImplementationOnce(async () => {
      store.find(item => item.id === "q-001")!.status = "active";
      memoryHandler?.({ scopeKey: "account:local" });
      return { scopeKey: "account:local", approved: ["q-001"], rejected: [], refused: [{ id: "q-002", reason: "This record is already rejected, not waiting for review." }] };
    });
    const onError = vi.fn();
    mount({ onError });
    await flush();
    click(section("Waiting for you"));
    click(buttonNamed("Remember all 2")!);
    await flush();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("1 of 2 could not be saved"));
    expect(waitingRows()).toHaveLength(1);
    expect(memoryRow("Proposal number 2")).toBeDefined();
  });

  it("search finds a memory from the last page", async () => {
    store = Array.from({ length: 70 }, (_, index) => ({ ...record(`a-${index}`, `Ordinary memory ${index}`), updatedAt: minutesAgo(index) }));
    store.push({ ...record("a-late", "Deploys from a laptop only"), updatedAt: minutesAgo(500) });
    mount();
    await flush();
    await setSearch("laptop");
    expect(pageCursorsOf).toContain("50");
    expect(container.textContent).toContain("Deploys from a laptop only");
    expect(container.textContent).toContain("1 memory for");
  });
});

// testing/feat-memory-retention.md: clean-up settings, the Retired list with
// Restore, and retention sweeps in Activity.
describe("MemoryDialog retention", () => {
  let retention: MemoryRetentionSettings;
  beforeEach(() => {
    retention = { scopeKey: "account:local", proposalTtlDays: 7, retireUnusedAfterDays: 90, maxProposals: 100, maxActive: 200, heldActive: 2, heldProposals: 1 };
    vi.spyOn(bridgeApi, "getRetentionSettings").mockImplementation(async () => structuredClone(retention));
    vi.spyOn(bridgeApi, "setRetentionSettings").mockImplementation(async (proposalTtlDays, retireUnusedAfterDays) => {
      retention = { ...retention, proposalTtlDays, retireUnusedAfterDays: retireUnusedAfterDays ?? undefined };
      return structuredClone(retention);
    });
    vi.spyOn(bridgeApi, "restoreMemoryRecord").mockImplementation(async recordId => {
      const old = store.find(item => item.id === recordId)!;
      const restored = { ...old, id: `${recordId}-back`, status: "active", supersedes: recordId };
      old.status = "superseded";
      store = [restored, ...store];
      memoryHandler?.({ scopeKey: "account:local" });
      return restored;
    });
  });

  it("says how long a waiting memory stays", async () => {
    mount();
    await flush();
    click(section("Waiting for you"));
    expect(container.textContent).toContain("Anything you leave goes away after 7 days.");
    expect(container.textContent).not.toContain("places are taken");
    retention.heldProposals = 85;
    act(() => memoryHandler?.({ scopeKey: "account:local" }));
    await flush();
    expect(container.textContent).toContain("85 of 100 places are taken");
  });

  it("saves a shorter expiry and never retiring from Settings", async () => {
    mount();
    await flush();
    click(tab("Settings"));
    expect(container.textContent).toContain("1 of 100 places are taken");
    await choose("Waiting memories go away", "After 3 days");
    await flush();
    expect(bridgeApi.setRetentionSettings).toHaveBeenLastCalledWith(3, 90);
    await choose("Retire unused memories", "Never");
    await flush();
    expect(bridgeApi.setRetentionSettings).toHaveBeenLastCalledWith(3, null);
  });

  it("lists retired memories and restores one", async () => {
    store.push({ ...record("r-old", "Keeps staging on Postgres 15", "fact"), status: "expired", provenance: "model_proposal", validTo: "2026-08-20T00:00:00Z" });
    mount();
    await flush();
    click(section("Retired"));
    expect(memoryRow("Keeps staging on Postgres 15").textContent).toContain("retired ");
    click(buttonNamed("Restore")!);
    await flush();
    expect(bridgeApi.restoreMemoryRecord).toHaveBeenCalledWith("r-old");
    expect(container.textContent).toContain("Nothing is retired.");
    click(section("Learned from chats"));
    expect(memoryRow("Keeps staging on Postgres 15")).toBeDefined();
  });

  const openNights = async () => {
    mount();
    await flush();
    click(tab("Activity"));
    click(section("While you slept"));
  };

  it("lists the runs that were not a night in plain words", async () => {
    vi.mocked(bridgeApi.memoryActivityLog).mockResolvedValue([
      { source: "retention", status: "completed", applied: 3, refused: 0, detail: "unused_retired", at: new Date().toISOString() },
      { source: "retention", status: "completed", applied: 12, refused: 0, detail: "proposals_expired", at: new Date().toISOString() },
      { source: "extraction", status: "completed", applied: 2, refused: 0, known: 3, at: new Date().toISOString() },
      { source: "extraction", status: "cancelled", applied: 0, refused: 0, detail: "nothing_new", at: new Date().toISOString() },
      { source: "extraction", status: "failed", applied: 0, refused: 0, detail: "the harness ended before answering", at: new Date().toISOString() },
    ]);
    await openNights();
    expect(container.textContent).toContain("No night has run yet.");
    const runs = container.querySelector('[aria-label="Other runs"]')!;
    expect(runs.textContent).toContain("Retired 3 unused memories");
    expect(runs.textContent).toContain("12 memories nobody answered went away");
    expect(runs.textContent).toContain("Read a chat and found 2 new memories, 3 already known");
    expect(runs.textContent).toContain("Nothing new to read");
    expect(runs.textContent).toContain("Failed: The harness ended before answering.");
    expect(runs.textContent).not.toContain("nothing_new");
  });

  it("opens a night, undoes one change and then the rest", async () => {
    const at = new Date().toISOString();
    vi.mocked(bridgeApi.memoryActivityLog).mockResolvedValue([{
      source: "consolidation", status: "completed", applied: 3, refused: 0, at, runId: "d1", spendMicrousd: 40_000,
      dream: { merged: 2, corrected: 0, expired: 0, grouped: 0, retired: 0, approved: 1, rejected: 0, kept: 5, undone: 0 },
    }]);
    const recordOf = (id: string, body: string, status: string) => ({ id, body, status, kind: "fact", pin: false });
    const report: MemoryDreamReport = {
      runId: "d1", trigger: "nightly", status: "completed", at, spendMicrousd: 40_000, kept: 5, refused: 0, deferred: 0,
      operations: [
        { index: 0, operation: "merge", before: [recordOf("a", "Works as an independent researcher", "active"), recordOf("b", "Is an independent researcher", "active")], after: [recordOf("a", "Works as an independent researcher", "superseded"), recordOf("b", "Is an independent researcher", "superseded"), recordOf("c", "Works as an independent researcher, sets own hours", "active")] },
        { index: 1, operation: "approve", before: [recordOf("p", "Writes commit messages in English", "proposed")], after: [recordOf("p", "Writes commit messages in English", "active")] },
      ],
    };
    vi.spyOn(bridgeApi, "getDreamReport").mockResolvedValue(structuredClone(report));
    const undoOne = vi.spyOn(bridgeApi, "undoDreamOperation").mockImplementation(async (_runId, index) => {
      const next = structuredClone(report);
      next.operations[index].undoneAt = at;
      return { report: next, skipped: [] };
    });
    const undoAll = vi.spyOn(bridgeApi, "undoDream").mockImplementation(async () => {
      const next = structuredClone(report);
      next.operations.forEach(operation => { operation.undoneAt = at; });
      return { report: next, skipped: [] };
    });
    await openNights();
    const night = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(button => button.textContent === "Merged 2, saved 1")!;
    expect(night.closest('[data-slot="disclosure-row"]')!.textContent).toMatch(/\d\d:\d\d · \$0\.04/);
    click(night);
    await flush();
    const changes = document.querySelector('[aria-label="What changed"]')!;
    expect(changes.textContent).toContain("Merged 2");
    expect(changes.textContent).toContain("Works as an independent researcher, sets own hours");
    expect(changes.textContent).toContain("Saved");
    click([...changes.querySelectorAll("button")].find(button => button.textContent === "Undo")!);
    await flush();
    expect(undoOne).toHaveBeenCalledTimes(1);
    expect(undoOne).toHaveBeenCalledWith("d1", 0);
    expect(changes.textContent).toContain("Undone");
    click(buttonNamed("Undo all")!);
    await flush();
    expect(undoAll).toHaveBeenCalledWith("d1");
    expect(changes.textContent?.match(/Undone/g)).toHaveLength(2);
    expect(buttonNamed("Undo all")!.disabled).toBe(true);
  });

  it("closes a night whose report cannot be read", async () => {
    vi.mocked(bridgeApi.memoryActivityLog).mockResolvedValue([{
      source: "consolidation", status: "completed", applied: 1, refused: 0, at: new Date().toISOString(), runId: "d1",
      dream: { merged: 1, corrected: 0, expired: 0, grouped: 0, retired: 0, approved: 0, rejected: 0, kept: 5, undone: 0 },
    }]);
    vi.spyOn(bridgeApi, "getDreamReport").mockRejectedValue(new Error("no"));
    await openNights();
    const night = () => [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(button => button.textContent === "Merged 1")!;
    click(night());
    await flush();
    expect(night().getAttribute("aria-expanded")).toBe("false");
  });

  it("runs a night on request", async () => {
    const start = vi.spyOn(bridgeApi, "startDream").mockResolvedValue({ runId: "d2", alreadyOpen: false });
    await openNights();
    click(buttonNamed("Run now")!);
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("says what a night that only sorted did", async () => {
    vi.mocked(bridgeApi.memoryActivityLog).mockResolvedValue([{
      source: "consolidation", status: "completed", applied: 0, refused: 0, at: new Date().toISOString(), runId: "d1",
      dream: { merged: 0, corrected: 0, expired: 0, grouped: 0, retired: 0, approved: 0, rejected: 0, kept: 5, undone: 0, sorted: 12, topics: 1 },
    }]);
    await openNights();
    expect(container.textContent).toMatch(/Sorted 12 into 1 topic(?!s)/);
    expect(container.textContent).not.toContain("othing to change");
  });
});

describe("Memory clean-up", () => {
  const notice = () => document.querySelector('[aria-label="Memory clean-up"]');
  const suggest = (...found: [string, string][]) => vi.spyOn(bridgeApi, "memoryCleanupSuggestions").mockImplementation(async () => ({
    scopeKey: "account:local",
    suggestions: found.map(([id, reason]) => ({ record: store.find(item => item.id === id)!, reason })),
  }));

  it("shows nothing when there is nothing to clear, or the read fails", async () => {
    const onError = vi.fn();
    const read = suggest();
    mount({ onError });
    await flush();
    expect(read).toHaveBeenCalled();
    expect(notice()).toBeNull();
    read.mockRejectedValue(new Error("no"));
    act(() => memoryHandler!({ scopeKey: "account:local" }));
    await flush();
    expect(notice()).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it("clears every suggestion in one call", async () => {
    suggest(["r-tabs", "agent_reply"], ["r-tz", "duplicate"]);
    const clean = vi.spyOn(bridgeApi, "cleanUpMemory").mockImplementation(async retire => ({ retired: retire, kept: [], refused: [] }));
    mount();
    await flush();
    expect(notice()!.textContent).toContain("2 saved memories look like mistakes");
    click(buttonNamed("Clear 2")!);
    await flush();
    expect(clean).toHaveBeenCalledTimes(1);
    expect(clean).toHaveBeenCalledWith(["r-tabs", "r-tz"], []);
    expect(notice()).toBeNull();
  });

  it("keeps one and leaves the rest to decide", async () => {
    suggest(["r-tabs", "agent_reply"], ["r-tz", "duplicate"]);
    const clean = vi.spyOn(bridgeApi, "cleanUpMemory").mockImplementation(async (_retire, keep) => ({ retired: [], kept: keep, refused: [] }));
    mount();
    await flush();
    click(buttonNamed("Show")!);
    expect(notice()!.textContent).toContain("An agent's message, saved as your words");
    expect(notice()!.textContent).toContain("Repeats another memory");
    click(document.querySelector('[aria-label="Keep: Prefers tabs over spaces"]')!);
    await flush();
    expect(clean).toHaveBeenCalledWith([], ["r-tabs"]);
    expect(notice()!.textContent).toContain("1 saved memory looks like a mistake");
    expect(buttonNamed("Clear 1")).toBeTruthy();
  });

  it("says so when a memory changed since, and keeps it listed", async () => {
    const onError = vi.fn();
    suggest(["r-tabs", "agent_reply"]);
    vi.spyOn(bridgeApi, "cleanUpMemory").mockImplementation(async retire => ({ retired: [], kept: [], refused: retire.map(id => ({ id, reason: "changed" })) }));
    mount({ onError });
    await flush();
    click(buttonNamed("Clear 1")!);
    await flush();
    expect(onError).toHaveBeenCalledWith("1 memory changed since, so nothing was done to it.");
    expect(notice()).not.toBeNull();
  });
});

describe("a project", () => {
  const SHOP = "project:acme/storefront";
  const DOCS = "project:acme/docs";
  const about = (scopeKey: string, id: string, body: string, status = "active"): MemoryRecord => ({ ...record(id, body, "decision"), scopeKey, status, provenance: "model_proposal" });

  beforeEach(() => {
    store.push(
      about(SHOP, "s-parquet", "The export job writes Parquet"),
      about(SHOP, "s-retry", "Checkout never retries a payment twice", "proposed"),
      about(SHOP, "s-old", "The importer runs on Sundays", "expired"),
      about(DOCS, "d-tag", "The docs deploy from the release tag"),
    );
    vi.mocked(bridgeApi.listMemoryRecords).mockImplementation(async (scopeKey, status) => ({
      scopeKey,
      records: store.filter(item => item.scopeKey === scopeKey && item.status === (status ?? "active")),
    }));
    vi.mocked(bridgeApi.memoryProjects).mockImplementation(async () => {
      const count = (scopeKey: string, status: string) => store.filter(item => item.scopeKey === scopeKey && item.status === status).length;
      return {
        projects: [SHOP, DOCS].map(scopeKey => ({
          scopeKey, name: scopeKey.slice("project:".length),
          active: count(scopeKey, "active"), waiting: count(scopeKey, "proposed"), retired: count(scopeKey, "expired"),
        })),
      };
    });
    vi.spyOn(bridgeApi, "moveMemoryRecord").mockImplementation(async (recordId, scopeKey) => {
      const old = store.find(item => item.id === recordId)!;
      const moved: MemoryRecord = { ...old, id: `${old.id}-moved`, scopeKey, supersedes: old.id };
      old.status = "superseded";
      store = [moved, ...store];
      memoryHandler?.({ scopeKey });
      return moved;
    });
  });

  const openProject = async (name = "acme/storefront") => {
    mount();
    await flush();
    click(section(name));
    await flush();
  };

  it("counts what waits everywhere and shows only the picked project's memories", async () => {
    await openProject();
    expect(tab("Memories").textContent).toContain("2");
    expect(container.textContent).toContain("The export job writes Parquet");
    expect(container.textContent).toContain("Checkout never retries a payment twice");
    expect(container.textContent).not.toContain("The docs deploy");
    expect(container.textContent).not.toContain("Prefers tabs over spaces");
    click(section("acme/docs"));
    await flush();
    expect(container.textContent).toContain("The docs deploy from the release tag");
    expect(container.textContent).not.toContain("Parquet");
  });

  it("keeps project memories out of the person's own list, and search finds them", async () => {
    mount();
    await flush();
    expect(container.textContent).toContain("Prefers tabs over spaces");
    expect(container.textContent).not.toContain("Parquet");
    await setSearch("parquet");
    await flush();
    expect(memoryRow("The export job writes Parquet")).toBeDefined();
  });

  it("moves one to every chat, and the project stops listing it", async () => {
    await openProject();
    await openMemory("The export job writes Parquet");
    click([...memoryRow("The export job writes Parquet").querySelectorAll("button")].find(button => button.textContent === "Move")!);
    await act(async () => { menuItem("Move to Every chat").click(); });
    await flush();
    expect(bridgeApi.moveMemoryRecord).toHaveBeenCalledWith("s-parquet", "account:local");
    expect(container.textContent).not.toContain("The export job writes Parquet");
    click(section("Learned from chats"));
    await flush();
    expect(container.textContent).toContain("The export job writes Parquet");
  });

  it("moves a saved memory to a project", async () => {
    mount();
    await flush();
    click(await inMemory("Works in IST", "Move"));
    await act(async () => { menuItem("Move to acme/docs").click(); });
    await flush();
    expect(bridgeApi.moveMemoryRecord).toHaveBeenCalledWith("r-tz", DOCS);
    expect(container.textContent).not.toContain("Works in IST");
  });

  it("adds a memory straight to a project", async () => {
    mount();
    await flush();
    setBody("The storefront runs on Node 22");
    await choose("Who should know it", "acme/storefront");
    click(buttonNamed("Save")!);
    await flush();
    await flush();
    expect(bridgeApi.moveMemoryRecord).toHaveBeenCalledWith(expect.any(String), SHOP);
    expect(section("acme/storefront").getAttribute("aria-current")).toBe("page");
    expect(memoryRow("The storefront runs on Node 22")).toBeDefined();
  });

  it("answers and restores in place", async () => {
    const restore = vi.spyOn(bridgeApi, "restoreMemoryRecord").mockImplementation(async recordId => {
      const found = store.find(item => item.id === recordId)!;
      found.status = "active";
      memoryHandler?.({ scopeKey: SHOP });
      return found;
    });
    await openProject();
    click(byLabel("Remember: Checkout never retries a payment twice"));
    await flush();
    expect(bridgeApi.approveMemoryRecord).toHaveBeenCalledWith("s-retry");
    expect(container.querySelector('section[aria-label="Waiting for you"]')).toBeNull();
    click([...container.querySelectorAll('[data-slot="disclosure-row"] button[aria-expanded]')].find(button => button.textContent === "Retired")!);
    click(buttonNamed("Restore")!);
    await flush();
    expect(restore).toHaveBeenCalledWith("s-old");
  });

  it("says why it is empty when no project has a GitHub remote", async () => {
    vi.mocked(bridgeApi.memoryProjects).mockResolvedValue({ projects: [] });
    await openProject("Your projects");
    expect(container.textContent).toContain("No GitHub projects yet");
  });

  it("reports a failed move and keeps the memory", async () => {
    const onError = vi.fn();
    vi.mocked(bridgeApi.moveMemoryRecord).mockRejectedValue(new Error("Memory is full."));
    mount({ onError });
    await flush();
    click(await inMemory("Works in IST", "Move"));
    await act(async () => { menuItem("Move to acme/docs").click(); });
    await flush();
    expect(onError).toHaveBeenCalled();
    expect(container.textContent).toContain("Works in IST");
  });
});
