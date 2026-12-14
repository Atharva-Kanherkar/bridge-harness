// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedAgentStatus } from "./protocol/generated/protocol";

// The first-run guide through the real App and the api layer's mock backend.
// `?mockFirstRun` starts the mock empty, the way a new install starts, and the
// flag is read when the api module loads, so every case loads App afresh.
// `?mockFirstRun=plain` makes the default demo folder a plain folder and any
// other folder a repository.
//
// Loading App afresh transforms its whole tree on a cold cache, which took
// over five seconds on a loaded macOS runner. A test that times out keeps
// running in the background and drives the next test's container, so one
// slow load failed every case in the file: give each case room instead.
vi.setConfig({ testTimeout: 30_000 });

const ONBOARDING = "bridge.agent-onboarding.v1";
const FIRST_RUN = "bridge.first-run.v1";
const EXAMPLE = "Read this project and suggest one small improvement. Then make it.";

let container: HTMLDivElement | undefined;
let root: Root | undefined;
let store: Map<string, string>;
let api: typeof import("./api");
/** What the next folder picks answer, in order; the demo folder once empty. */
let picks: string[] = [];

const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

async function mount(query: string | null, initial: Record<string, string> = {}, keepStore = false) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (!keepStore) store = new Map(Object.entries(initial));
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  if (!keepStore) {
    picks = [];
    history.replaceState(null, "", query === null ? "/" : `/?${query}`);
    vi.resetModules();
    vi.doMock("./pathPicker", () => ({ pickPath: async (_options: unknown, demoPath: string) => picks.shift() ?? demoPath }));
    api = await import("./api");
  }
  const { App } = await import("./App");
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    root = createRoot(container!);
    root.render(<App />);
  });
  await settle();
}

function unmount() {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
}

afterEach(() => {
  vi.useRealTimers();
  unmount();
  vi.restoreAllMocks();
  vi.doUnmock("./pathPicker");
  history.replaceState(null, "", "/");
});

const buttons = (label: string) => [...container!.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent?.trim() === label);
const button = (label: string) => buttons(label)[0];
const byLabel = (label: string) => [...container!.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === label);
const guide = () => container!.querySelector<HTMLElement>("[data-first-run-guide]");
const composerField = () => [...container!.querySelectorAll<HTMLTextAreaElement>("textarea")].find(field => field.placeholder.startsWith("Ask Bridge"));
const chatField = () => [...container!.querySelectorAll<HTMLTextAreaElement>("textarea")].find(field => field.placeholder.startsWith("Message Bridge") || field.placeholder.startsWith("Send a follow-up"));
const workMode = () => container!.querySelector<HTMLButtonElement>('[aria-label^="Work mode:"]')?.getAttribute("aria-label");
const repoChip = () => container!.querySelector<HTMLButtonElement>('[aria-label="Chat context"] button');
const repoMenuItem = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Repository"] button')].find(item => item.textContent === label);

async function click(target: HTMLElement | undefined, ms = 40) {
  expect(target).toBeTruthy();
  await act(async () => target!.click());
  await settle(ms);
}

async function type(field: HTMLTextAreaElement, text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function send(field: HTMLTextAreaElement) {
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle(120);
}

async function chooseWorkMode(label: string) {
  await click(container!.querySelector<HTMLButtonElement>('[aria-label^="Work mode:"]')!);
  const item = [...document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Work mode"] [role="menuitemradio"]')].find(row => row.textContent?.includes(label));
  await click(item);
}

/** Past the setup wizard, with the guide armed the way finishing it arms it. */
const armed = { [ONBOARDING]: "complete", [FIRST_RUN]: "armed" };

/** The guide's own "Add project", or the Projects list's once a folder exists. */
/** The hero's Add project while no folder is picked, then the repository menu's. */
async function addProject() {
  if (button("Add project")) return click(button("Add project"), 80);
  await click(repoChip() ?? undefined);
  await click(repoMenuItem("Add project…"), 80);
}
async function chooseProject(title: string) {
  await click(repoChip() ?? undefined);
  await click(repoMenuItem(title), 80);
}
const newChat = () => click(byLabel("New Chat"), 80);
const settingsButton = () => [...container!.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label")?.startsWith("Open settings for"));
const leaveForSettings = () => click(settingsButton(), 80);
/** No turn runs, so the guide stays on its review step. */
const noTurns = () => vi.spyOn(api.bridgeApi, "submitInput").mockResolvedValue({ disposition: "startedNewTurn", interceptions: [] });
const changesCallsFor = (spy: { mock: { calls: unknown[][] } }, sessionId: string) => spy.mock.calls.filter(call => call[0] === sessionId).length;
const firstChatId = () => api.bridgeApi.state().then(state => state.sessions[0]?.id);

describe("arming the first-run guide", () => {
  it("shows the setup wizard first on a new install, then the guide on its first step", async () => {
    const codex: ManagedAgentStatus = { agentId: "codex", label: "Codex", backing: "external", state: "external", pinnedVersion: "1", removable: false, consecutiveFailures: 0, updateAvailable: false };
    await mount("mockFirstRun");
    expect(button("Continue"), "the setup wizard opens first").toBeTruthy();
    expect(guide()).toBeNull();
    expect(store.get(FIRST_RUN)).toBeUndefined();

    vi.spyOn(api.bridgeApi, "listManagedAgents").mockResolvedValue({ agents: [codex] });
    const health = await api.bridgeApi.health();
    const adapters = health.adapters.filter(adapter => adapter.id === "codex").map(adapter => ({ ...adapter, available: true, authState: "signed_in" as const }));
    vi.spyOn(api.bridgeApi, "refreshModelCatalogs").mockResolvedValue({ ...health, adapters });
    vi.spyOn(api.bridgeApi, "health").mockResolvedValue({ ...health, adapters });
    await settle();
    const codexChoice = [...container!.querySelectorAll("label")].find(item => item.textContent?.includes("Codex"))?.querySelector("input");
    await click(codexChoice ?? undefined);
    await click(button("Continue"), 80);
    await click(button("Start using Bridge"), 120);

    expect(store.get(FIRST_RUN)).toBe("armed");
    expect(guide()?.dataset.firstRunGuide).toBe("project");
    expect(guide()?.textContent).toContain("Add a Git project");
    expect(buttons("Add project")).toHaveLength(1);
    const heading = guide()!.querySelector("h2")!;
    expect(guide()!.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(guide()!.dataset.slot).toBe("card");
  });

  it("is not armed when the wizard was finished before", async () => {
    await mount("mockFirstRun", { [ONBOARDING]: "complete" });
    expect(button("Start using Bridge")).toBeUndefined();
    expect(guide()).toBeNull();
    expect(store.get(FIRST_RUN)).toBeUndefined();
    expect(buttons("Add project")).toHaveLength(1);
  });

  it("stays out of the default mock data, which skips the wizard too", async () => {
    await mount(null);
    expect(button("Continue")).toBeUndefined();
    expect(button("Start using Bridge")).toBeUndefined();
    expect(guide()).toBeNull();
    expect(store.get(FIRST_RUN)).toBeUndefined();
  });
});

describe("the guide's first step", () => {
  it("accepts a plain folder, names it, and offers another folder", async () => {
    await mount("mockFirstRun=plain", armed);
    await addProject();
    expect(guide()?.dataset.firstRunGuide).toBe("project");
    expect(guide()?.textContent).toContain("The folder project is not a Git repository. Bridge opened it, but an isolated worktree needs a Git repository.");
    // One sentence in one flow element: the description is a flex column, so loose text and the name would stack.
    const notice = guide()?.querySelector("[data-slot=alert-description]");
    expect(notice?.childNodes).toHaveLength(1);
    expect(notice?.children).toHaveLength(1);
    expect(notice?.firstElementChild?.textContent).toBe("The folder project is not a Git repository. Bridge opened it, but an isolated worktree needs a Git repository.");
    const name = [...guide()!.querySelectorAll("span")].find(span => span.textContent === "project");
    expect(name?.className).toContain("text-foreground");
    // The guide's own button is gone; another folder is added from the repository menu.
    expect(buttons("Add project")).toHaveLength(0);
    expect(document.activeElement, "focus goes to the composer once the guide's button is gone").toBe(composerField());

    (document.activeElement as HTMLElement | null)?.blur();
    await click(button("Choose another folder"), 80);
    expect(guide()?.dataset.firstRunGuide).toBe("task");
    expect(guide()?.textContent).not.toContain("is not a Git repository");
    expect(guide()?.textContent).toContain("Added another-project.");
    expect(document.activeElement).toBe(composerField());
    expect(workMode()).toBe("Work mode: Isolated worktree");
    expect(guide()?.textContent).toContain("It runs in its own worktree, a separate checkout of your repository, so its edits go there instead of your own checkout.");
    expect(container!.querySelector('[aria-live="polite"]')?.textContent).toBe("Step 1 done. Added another-project.");
  });

  it("describes the draft's own folder when it is plain, even with a repository connected", async () => {
    await mount("mockFirstRun=plain", armed);
    await addProject();
    await click(button("Choose another folder"), 80);
    expect(guide()?.dataset.firstRunGuide).toBe("task");

    await chooseProject("project");
    expect(guide()?.dataset.firstRunGuide).toBe("project");
    expect(guide()?.textContent).toContain("The folder project is not a Git repository.");
    expect(guide()?.textContent).not.toContain("Added another-project.");
    // The live region follows the guide back: no stale "Step 1 done".
    const live = container!.querySelector('[aria-live="polite"]')?.textContent;
    expect(live).not.toContain("Step 1 done");
    expect(live).toBe("The folder project is not a Git repository. An isolated worktree needs a Git repository.");
  });
});

describe("the first chat's work mode", () => {
  it("comes back on a new draft after leaving the screen", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    expect(workMode()).toBe("Work mode: Isolated worktree");
    await leaveForSettings();
    await newChat();
    expect(guide()?.dataset.firstRunGuide).toBe("task");
    expect(workMode()).toBe("Work mode: Isolated worktree");
  });

  it("stays off once switched off, across a project switch and a new draft", async () => {
    await mount("mockFirstRun=plain", armed);
    picks = ["/Users/you/Developer/repo-a"];
    await addProject();
    expect(workMode()).toBe("Work mode: Isolated worktree");
    await chooseWorkMode("Work on branch");
    expect(guide()?.textContent).toContain("Work mode is set to Work on branch, so this chat runs in your own checkout.");

    picks = ["/Users/you/Developer/repo-b"];
    await addProject();
    expect(guide()?.textContent).toContain("Added repo-b.");
    expect(workMode()).toBe("Work mode: Work on branch");

    await leaveForSettings();
    await newChat();
    expect(workMode()).toBe("Work mode: Work on branch");

    const create = vi.spyOn(api.bridgeApi, "createConfiguredChatSession");
    noTurns();
    await type(composerField()!, "tidy the readme");
    await send(composerField()!);
    const created = await create.mock.results[0].value;
    expect(created.configuration.settings.createWorktree).toBe(false);
    await newChat();
    expect(guide()?.textContent).toContain("Your first chat runs in your own checkout.");
  });

  it("is not set on a second chat once the first chat exists", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    expect(workMode()).toBe("Work mode: Isolated worktree");
    noTurns();
    await type(composerField()!, "tidy the readme");
    await send(composerField()!);
    await newChat();
    expect(guide()?.dataset.firstRunGuide).toBe("review");
    expect(guide()?.textContent).toContain("Your first chat runs in its own worktree, a separate checkout of your repository.");
    expect(workMode(), "the second chat keeps the stored default").toBe("Work mode: Work on branch");
  });

  it("moves an open draft to a newly connected folder, keeping its text and model and dropping isolation for a plain folder", async () => {
    await mount("mockFirstRun=plain", armed);
    picks = ["/Users/you/Developer/repo-a"];
    await addProject();
    await chooseWorkMode("Work on branch");
    await chooseWorkMode("Isolated worktree");
    expect(workMode()).toBe("Work mode: Isolated worktree");

    const modelButton = [...container!.querySelectorAll<HTMLButtonElement>("button")].find(item => (item.getAttribute("aria-label") ?? "").startsWith("Chat model:"))!;
    await click(modelButton);
    await click([...container!.querySelectorAll<HTMLButtonElement>("button")].find(item => (item.textContent ?? "").includes("Claude Opus")));
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle();
    await type(composerField()!, "keep these words");

    // The repository menu's Add project; the default demo folder is plain here.
    await addProject();
    expect(guide()?.dataset.firstRunGuide).toBe("project");
    expect(guide()?.textContent).toContain("The folder project is not a Git repository.");
    expect(composerField()!.value).toBe("keep these words");
    expect(workMode()).toBe("Work mode: Work on branch");

    const create = vi.spyOn(api.bridgeApi, "createConfiguredChatSession");
    noTurns();
    await send(composerField()!);
    expect(create).toHaveBeenCalledOnce();
    const request = create.mock.calls[0][0];
    const plain = (await api.bridgeApi.state()).workspaces.find(item => item.title === "project");
    expect(request.workspaceId).toBe(plain?.id);
    expect(request.overrides).toMatchObject({ model: { harness: "claude", model: "opus" } });
    expect(request.overrides?.createWorktree).toBeUndefined();
  });
});

describe("the example task", () => {
  it("fills the composer and never sends it or replaces typed text", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    const create = vi.spyOn(api.bridgeApi, "createConfiguredChatSession");
    await type(composerField()!, "my own words");
    expect(button("Use an example")).toBeUndefined();
    await type(composerField()!, "");

    await click(button("Use an example"));
    expect(composerField()!.value).toBe(EXAMPLE);
    expect(button("Use an example")).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("the review step", () => {
  it("marks only the first turn's Review, and pressing it ends the guide", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    await click(button("Use an example"));
    await send(composerField()!);
    await type(chatField()!, "and one more change");
    await send(chatField()!);

    const reviews = [...container!.querySelectorAll<HTMLButtonElement>("[data-review-changes]")];
    expect(reviews.length).toBe(2);
    const marked = [...container!.querySelectorAll<HTMLButtonElement>("[data-first-run-review]")];
    expect(marked).toHaveLength(1);
    expect(marked[0]).toBe(reviews[0]);

    await click(marked[0]);
    expect(store.get(FIRST_RUN)).toBe("done");
    expect(container!.querySelector("[data-first-run-review]")).toBeNull();
    await newChat();
    expect(guide()).toBeNull();
  });

  it("shows the finished card until Review is pressed, opens the chat from it, and closes as done", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    await click(button("Use an example"));
    await send(composerField()!);
    await newChat();
    expect(guide()?.dataset.firstRunGuide).toBe("done");
    expect(guide()?.textContent).toContain("Your first changes are ready to review");
    expect(guide()?.textContent).not.toMatch(/verified|approv|sandbox|not touched/i);
    expect(workMode(), "a second chat keeps the stored default").toBe("Work mode: Work on branch");

    await click(button("Open chat"), 80);
    expect(guide()).toBeNull();
    expect(container!.querySelector("[data-first-run-review]"), "the first chat is open").toBeTruthy();

    await newChat();
    await click(button("Close"));
    expect(store.get(FIRST_RUN)).toBe("done");
    expect(guide()).toBeNull();
    expect(document.activeElement).toBe(composerField());
  });

  it("stays dismissed across a restart and hands focus to the composer", async () => {
    await mount("mockFirstRun", armed);
    await click(button("Dismiss"));
    expect(guide()).toBeNull();
    expect(store.get(FIRST_RUN)).toBe("dismissed");
    expect(document.activeElement).toBe(composerField());
    expect(buttons("Add project")).toHaveLength(1);

    unmount();
    await mount("mockFirstRun", {}, true);
    expect(guide()).toBeNull();
  });
});

describe("the guide's changes poll", () => {
  it("does not start when the guide is not armed", async () => {
    await mount("mockFirstRun", { [ONBOARDING]: "complete" });
    await addProject();
    noTurns();
    await type(composerField()!, "tidy the readme");
    await send(composerField()!);
    const id = (await firstChatId())!;
    const changes = vi.spyOn(api.bridgeApi, "sessionChanges");
    await newChat();
    expect(changesCallsFor(changes, id)).toBe(0);
  });

  it("runs on the review step and stops on another screen and at dismissed", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    noTurns();
    await type(composerField()!, "tidy the readme");
    await send(composerField()!);
    const id = (await firstChatId())!;
    const changes = vi.spyOn(api.bridgeApi, "sessionChanges");
    await newChat();
    expect(guide()?.dataset.firstRunGuide).toBe("review");
    expect(changesCallsFor(changes, id), "started on the review step").toBeGreaterThan(0);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await leaveForSettingsFake();
    changes.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(changesCallsFor(changes, id), "stopped while another screen shows").toBe(0);

    await act(async () => byLabel("New Chat")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(changesCallsFor(changes, id), "back on the new-chat screen").toBeGreaterThan(0);

    await act(async () => button("Dismiss").click());
    changes.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(changesCallsFor(changes, id), "stopped at dismissed").toBe(0);
  });

  it("stops once the changes are ready", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    await click(button("Use an example"));
    await send(composerField()!);
    const id = (await firstChatId())!;
    const changes = vi.spyOn(api.bridgeApi, "sessionChanges");
    // Faked before the poll starts, so its next ticks are under the test's clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => byLabel("New Chat")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(guide()?.dataset.firstRunGuide).toBe("done");
    expect(changesCallsFor(changes, id), "measured once on the new-chat screen").toBeGreaterThan(0);

    changes.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(changesCallsFor(changes, id), "stopped at done").toBe(0);
    expect(guide()?.dataset.firstRunGuide).toBe("done");
  });
});

async function leaveForSettingsFake() {
  await act(async () => settingsButton()!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
}
