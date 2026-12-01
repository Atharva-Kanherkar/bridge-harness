// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedAgentStatus } from "./protocol/generated/protocol";

// The first-run guide through the real App and the api layer's mock backend.
// `?mockFirstRun` starts the mock empty, the way a new install starts, and the
// flag is read when the api module loads, so every case loads App afresh.

const ONBOARDING = "bridge.agent-onboarding.v1";
const FIRST_RUN = "bridge.first-run.v1";

let container: HTMLDivElement | undefined;
let root: Root | undefined;
let store: Map<string, string>;
let api: typeof import("./api");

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
    history.replaceState(null, "", query === null ? "/" : `/?${query}`);
    vi.resetModules();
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
  unmount();
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
});

const buttons = (label: string) => [...container!.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent?.trim() === label);
const button = (label: string) => buttons(label)[0];
const guide = () => container!.querySelector<HTMLElement>("[data-first-run-guide]");
const composerField = () => [...container!.querySelectorAll<HTMLTextAreaElement>("textarea")].find(field => field.placeholder.startsWith("Ask Bridge"));
const workMode = () => container!.querySelector<HTMLButtonElement>('[aria-label^="Work mode:"]');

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
  await click(workMode()!);
  const item = [...document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Work mode"] [role="menuitemradio"]')].find(row => row.textContent?.includes(label));
  await click(item);
}

/** Past the setup wizard, with the guide armed the way finishing it arms it. */
const armed = { [ONBOARDING]: "complete", [FIRST_RUN]: "armed" };

async function addProject() {
  await click(button("Add project"), 80);
}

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

describe("the guide's steps", () => {
  it("accepts a plain folder, says why it cannot isolate, and offers another folder", async () => {
    await mount("mockFirstRun=plain", armed);
    await addProject();
    expect(guide()?.dataset.firstRunGuide).toBe("project");
    expect(guide()?.textContent).toContain("project is not a Git repository. Bridge opened it, but an isolated worktree needs a Git repository.");
    expect(buttons("Add project").length).toBeLessThanOrEqual(1);

    await click(button("Choose another folder"), 80);
    expect(guide()?.dataset.firstRunGuide).toBe("task");
    expect(guide()?.textContent).not.toContain("is not a Git repository");
    expect(guide()?.textContent).toContain("Added another-project.");
    expect(workMode()?.getAttribute("aria-label")).toBe("Work mode: Isolated worktree");
    expect(guide()?.textContent).toContain("It runs in its own worktree, a separate checkout of your repository. Your own checkout is not touched.");
  });

  it("sets isolation once for the first chat, keeps it off once switched off, and leaves the second chat on the default", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    expect(workMode()?.getAttribute("aria-label")).toBe("Work mode: Isolated worktree");

    await chooseWorkMode("Work on branch");
    expect(workMode()?.getAttribute("aria-label")).toBe("Work mode: Work on branch");
    expect(guide()?.textContent).toContain("Work mode is set to Work on branch, so this chat runs in your own checkout.");
    await settle(80);
    expect(workMode()?.getAttribute("aria-label")).toBe("Work mode: Work on branch");

    const create = vi.spyOn(api.bridgeApi, "createConfiguredChat");
    // No turn runs, so the guide waits on the review step instead of finishing.
    vi.spyOn(api.bridgeApi, "submitInput").mockResolvedValue({ disposition: "startedNewTurn", interceptions: [] });
    await type(composerField()!, "tidy the readme");
    await send(composerField()!);
    expect(create).toHaveBeenCalledOnce();
    const created = await create.mock.results[0].value;
    expect(created.configuration.settings.createWorktree).toBe(false);

    await click([...container!.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === "New Chat"), 80);
    expect(guide()?.dataset.firstRunGuide).toBe("review");
    expect(guide()?.textContent).toContain("Your first chat runs in your own checkout.");
    expect(workMode()?.getAttribute("aria-label")).toBe("Work mode: Work on branch");
  });

  it("fills the composer with the example and never sends it or replaces typed text", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    const create = vi.spyOn(api.bridgeApi, "createConfiguredChat");
    await type(composerField()!, "my own words");
    expect(button("Use an example")).toBeUndefined();
    await type(composerField()!, "");

    await click(button("Use an example"));
    expect(composerField()!.value).toBe("Read this project and suggest one small improvement. Then make it.");
    expect(button("Use an example")).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it("marks the first turn's Review, then closes as done", async () => {
    await mount("mockFirstRun", armed);
    await addProject();
    await click(button("Use an example"));
    await send(composerField()!);

    const review = container!.querySelector<HTMLButtonElement>("[data-first-run-review]");
    expect(review, "the first turn's Review is marked").toBeTruthy();
    expect(review!.textContent).toContain("Review");
    expect(container!.querySelectorAll("[data-first-run-review]")).toHaveLength(1);

    await click([...container!.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === "New Chat"), 120);
    expect(guide()?.dataset.firstRunGuide).toBe("done");
    expect(guide()?.textContent).toContain("Your first changes are ready to review");
    expect(guide()?.textContent).not.toMatch(/verified|approv|sandbox/i);
    expect(workMode()?.getAttribute("aria-label"), "a second chat keeps the default").toBe("Work mode: Work on branch");

    await click(button("Close"));
    expect(store.get(FIRST_RUN)).toBe("done");
    expect(guide()).toBeNull();
  });

  it("stays dismissed across a restart", async () => {
    await mount("mockFirstRun", armed);
    await click(button("Dismiss"));
    expect(guide()).toBeNull();
    expect(store.get(FIRST_RUN)).toBe("dismissed");
    expect(buttons("Add project")).toHaveLength(1);

    unmount();
    await mount("mockFirstRun", {}, true);
    expect(guide()).toBeNull();
  });
});
