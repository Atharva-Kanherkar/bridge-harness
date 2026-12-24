// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import type { PrewarmChatParams } from "./protocol/generated/protocol";
import { PREWARM_DEBOUNCE_MS } from "./useChatPrewarm";

// The new-chat draft's prewarm lifecycle (testing/perf-prewarm-claude-launch.md,
// C5 and F1 to F12). C5 pins how a draft is submitted with no warm process, so
// the prewarm wiring cannot alter what a Send with no reservation asks for.

let container: HTMLDivElement | undefined;
let root: Root | undefined;

async function mount(lastWorkspaceId: string | null) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  if (lastWorkspaceId) store.set("bridge.chat.lastWorkspaceId", lastWorkspaceId);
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
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    root = createRoot(container!);
    root.render(<App />);
  });
  await settle(20);
  const recommended = [...container.querySelectorAll("button")]
    .find(button => button.textContent === "Use recommended defaults");
  if (recommended) {
    await act(async () => recommended.click());
    await settle(40);
  }
}

afterEach(() => {
  act(() => root?.unmount());
  vi.restoreAllMocks();
  container?.remove();
  root = undefined;
  container = undefined;
});

async function settle(ms: number) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}

const byLabel = (label: string) => [...container!.querySelectorAll<HTMLButtonElement>("button")]
  .find(button => button.getAttribute("aria-label") === label);
const composerField = () => [...container!.querySelectorAll<HTMLTextAreaElement>("textarea")]
  .find(field => field.placeholder.startsWith("Ask Bridge"));

async function type(field: HTMLTextAreaElement, text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function send() {
  const composer = composerField()!;
  await act(async () => {
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await settle(80);
}

async function submitDraft(text: string) {
  await act(async () => byLabel("New Chat")!.click());
  await settle(20);
  const composer = composerField();
  expect(composer, "draft composer present").toBeTruthy();
  await type(composer!, text);
  await send();
}

const modelPicker = () => [...container!.querySelectorAll<HTMLButtonElement>("button")]
  .find(button => (button.getAttribute("aria-label") ?? "").startsWith("Chat model:"))!;

async function pickModel(label: string) {
  if (![...document.querySelectorAll<HTMLButtonElement>("button")].some(button => (button.textContent ?? "").includes(label))) {
    await act(async () => modelPicker().click());
  }
  const option = [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => (button.textContent ?? "").includes(label));
  expect(option, `the picker lists ${label}`).toBeTruthy();
  await act(async () => option!.click());
}

const runMode = (mode: "normal" | "auto") =>
  container!.querySelector<HTMLButtonElement>(`[role="radiogroup"][aria-label="Run mode"] [data-auto-mode="${mode}"]`)!;

/** The mock host's defaults pick Codex; these drafts resolve to Claude unless they pick a model. */
function claudeByDefault() {
  const resolve = bridgeApi.resolveChatSettings;
  return vi.spyOn(bridgeApi, "resolveChatSettings").mockImplementation(params =>
    resolve(params.overrides?.model ? params : { ...params, overrides: { ...params.overrides, model: { harness: "claude", model: "sonnet" } } }));
}

/** A host that warms: the first call reserves `reserved-1`, later ones keep the id they name. */
function warmingHost(reservedId = "reserved-1") {
  const prewarm = vi.spyOn(bridgeApi, "prewarmChat")
    .mockImplementation(async (params: PrewarmChatParams) => ({ outcome: "warming", reservedId: params.reservedId ?? reservedId }));
  const cancel = vi.spyOn(bridgeApi, "cancelChatPrewarm").mockResolvedValue({ cancelled: true });
  return { prewarm, cancel };
}

describe("new-chat draft submit before prewarm", () => {
  it.each([
    ["a direct draft", null, null],
    ["a workspace draft", "demo-1", "demo-1"],
  ])("submits %s exactly as today", async (_name, lastWorkspaceId, workspaceId) => {
    await mount(lastWorkspaceId);
    const configured = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    const speed = vi.spyOn(bridgeApi, "updateChatModel");
    await submitDraft("start the work");

    expect(configured).toHaveBeenCalledTimes(1);
    const [params] = configured.mock.calls[0];
    // Today's keys, in today's order: no reservation, no tool choice, no
    // Auto mode for a plain draft.
    expect(Object.keys(params)).toEqual(["workspaceId", "overrides", "expectedRevision", "title"]);
    expect(params).not.toHaveProperty("reservedId");
    expect(params.workspaceId ?? null).toBe(workspaceId);
    expect(params.title).toBeNull();
    expect(params.expectedRevision).toEqual(expect.objectContaining({ application: expect.any(Number), project: expect.any(Number) }));
    // No draft speed was picked, so no speed call follows the create.
    expect(speed).not.toHaveBeenCalled();
  });

  it("creates from the settings on screen without asking for them again", async () => {
    await mount("demo-1");
    const resolve = vi.spyOn(bridgeApi, "resolveChatSettings");
    const configured = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await act(async () => byLabel("New Chat")!.click());
    await settle(100);
    const asked = resolve.mock.calls.length;
    const held = await resolve.mock.results[asked - 1].value;
    await type(composerField()!, "start the work");
    await send();

    expect(resolve).toHaveBeenCalledTimes(asked);
    expect(configured).toHaveBeenCalledTimes(1);
    expect(configured.mock.calls[0][0].expectedRevision).toEqual(held.revision);
  });
});

/** The mock host's drafts resolve to Antigravity, a registry ACP agent, unless they pick a model. */
function antigravityByDefault() {
  const resolve = bridgeApi.resolveChatSettings;
  return vi.spyOn(bridgeApi, "resolveChatSettings").mockImplementation(async params => {
    const resolved = await resolve(params);
    return params.overrides?.model ? resolved : { ...resolved, model: { ...resolved.model, harness: "antigravity-acp", model: null } };
  });
}

/** App preferences that hold `choices` and remember what is saved, per test. */
function warmStartChoices(choices: Record<string, boolean> = {}) {
  let current = { ...choices };
  vi.spyOn(bridgeApi, "getAppPreferences").mockImplementation(async () => ({ revision: 0, values: { warmStart: { ...current } } }));
  return vi.spyOn(bridgeApi, "saveAppPreferences").mockImplementation(async values => {
    current = { ...current, ...values.warmStart };
    return { revision: 1, values: { warmStart: { ...current } } };
  });
}

const warmStartDialog = () => document.querySelector<HTMLElement>("[data-testid=\"warm-start-dialog\"]");
const dialogButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-testid=\"warm-start-dialog\"] button")]
  .find(button => button.textContent === text);

// testing/perf-acp-opt-in-prewarm.md E7.
describe("new-chat draft on an ACP agent", () => {
  it("asks once, warms nothing before the answer, and warms the draft once turned on", async () => {
    antigravityByDefault();
    const save = warmStartChoices();
    const { prewarm } = warmingHost();
    await mount("demo-1");
    await act(async () => byLabel("New Chat")!.click());
    await settle(700);
    expect(warmStartDialog(), "the dialog asks").toBeTruthy();
    expect(warmStartDialog()!.textContent).toContain("while you type?");
    expect(warmStartDialog()!.textContent).toContain("leaves an empty conversation");
    expect(prewarm, "nothing warms before the person answers").not.toHaveBeenCalled();

    await act(async () => dialogButton("Start while I type")!.click());
    await settle(700);
    expect(save).toHaveBeenCalledWith({ warmStart: { "antigravity-acp": true } });
    expect(warmStartDialog(), "answered, so it closes").toBeNull();
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it("saves no and never warms or asks again", async () => {
    antigravityByDefault();
    const save = warmStartChoices();
    const { prewarm } = warmingHost();
    await mount("demo-1");
    await act(async () => byLabel("New Chat")!.click());
    await settle(100);
    await act(async () => dialogButton("Don't start early")!.click());
    await settle(700);
    expect(save).toHaveBeenCalledWith({ warmStart: { "antigravity-acp": false } });
    expect(warmStartDialog()).toBeNull();
    await type(composerField()!, "hello");
    await settle(700);
    expect(prewarm).not.toHaveBeenCalled();
  });

  it("closing saves nothing and does not ask again in this run", async () => {
    antigravityByDefault();
    const save = warmStartChoices();
    const { prewarm } = warmingHost();
    await mount("demo-1");
    await act(async () => byLabel("New Chat")!.click());
    await settle(100);
    expect(warmStartDialog()).toBeTruthy();
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle(300);
    expect(warmStartDialog(), "closed").toBeNull();
    await act(async () => byLabel("New Chat")!.click());
    await settle(700);
    expect(warmStartDialog(), "not asked again").toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(prewarm).not.toHaveBeenCalled();
  });

  it("an agent already turned on warms with no dialog", async () => {
    antigravityByDefault();
    warmStartChoices({ "antigravity-acp": true });
    const { prewarm } = warmingHost();
    await mount("demo-1");
    await act(async () => byLabel("New Chat")!.click());
    await settle(700);
    expect(warmStartDialog()).toBeNull();
    expect(prewarm).toHaveBeenCalledTimes(1);
  });
});

describe("new-chat draft prewarm", () => {
  it("F1: the landing surface at app start warms nothing", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm } = warmingHost();
    await settle(700);
    expect(composerField(), "the landing composer is showing").toBeTruthy();
    expect(prewarm).not.toHaveBeenCalled();
  });

  it("F2: New Chat warms once, 400 ms later, with the draft's settings", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm } = warmingHost();
    // The click arms the timer, so while less than the debounce has passed
    // since it, nothing may have gone out. A slow runner can spend the whole
    // window rendering the click; then there is nothing left to observe.
    const clicked = performance.now();
    await act(async () => byLabel("New Chat")!.click());
    await settle(200);
    if (performance.now() - clicked < PREWARM_DEBOUNCE_MS) {
      expect(prewarm, "nothing inside the debounce").not.toHaveBeenCalled();
    }
    await settle(500);
    expect(prewarm).toHaveBeenCalledTimes(1);
    const [params] = prewarm.mock.calls[0];
    expect(Object.keys(params).sort()).toEqual(["expectedRevision", "overrides", "workspaceId"]);
    expect(params.workspaceId).toBe("demo-1");
    expect(params.expectedRevision).toEqual(expect.objectContaining({ application: expect.any(Number), project: expect.any(Number) }));
  });

  it("F3: the first keystroke on the landing surface arms it", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm } = warmingHost();
    await type(composerField()!, "h");
    await settle(600);
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(prewarm.mock.calls[0][0]).not.toHaveProperty("reservedId");
  });

  it("F4: model changes inside the debounce give one call; a later change keeps the reservation", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm } = warmingHost();
    await act(async () => byLabel("New Chat")!.click());
    await pickModel("Claude Opus");
    await pickModel("Claude Haiku");
    await settle(700);
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(prewarm.mock.calls[0][0].overrides.model).toMatchObject({ harness: "claude", model: "haiku" });
    await pickModel("Claude Opus");
    await settle(700);
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm.mock.calls[1][0]).toMatchObject({ reservedId: "reserved-1", overrides: { model: { harness: "claude", model: "opus" } } });
  });

  it("F5: Send passes the reservation to the create, then calls nothing more", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm, cancel } = warmingHost();
    const configured = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await act(async () => byLabel("New Chat")!.click());
    await settle(600);
    await type(composerField()!, "start the work");
    await send();
    expect(configured).toHaveBeenCalledTimes(1);
    expect(configured.mock.calls[0][0].reservedId).toBe("reserved-1");
    const calls = prewarm.mock.calls.length;
    await settle(600);
    expect(prewarm).toHaveBeenCalledTimes(calls);
    expect(cancel, "a sent reservation is the chat's, not cancelled").not.toHaveBeenCalled();
  });

  it("F6: Send inside the debounce after a change carries the new settings and the same reservation", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm } = warmingHost();
    const configured = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await act(async () => byLabel("New Chat")!.click());
    await settle(600);
    expect(prewarm).toHaveBeenCalledTimes(1);
    await pickModel("Claude Opus");
    await type(composerField()!, "with opus please");
    await send();
    expect(configured).toHaveBeenCalledTimes(1);
    expect(configured.mock.calls[0][0]).toMatchObject({ reservedId: "reserved-1", overrides: { model: { harness: "claude", model: "opus" } } });
    await settle(600);
    expect(prewarm, "the debounced change is never sent after Send").toHaveBeenCalledTimes(1);
  });

  it("F7: leaving the workspace view cancels once with the reservation", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { cancel } = warmingHost();
    await act(async () => byLabel("New Chat")!.click());
    await settle(600);
    const settings = [...container!.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.getAttribute("aria-label")?.startsWith("Open settings for"));
    await act(async () => settings!.click());
    await settle(40);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("reserved-1");
  });

  it("F7: unmount cancels once with the reservation", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { cancel } = warmingHost();
    await act(async () => byLabel("New Chat")!.click());
    await settle(600);
    act(() => root?.unmount());
    root = undefined;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("reserved-1");
  });

  it("F8: Auto mode cancels and stops calls; Normal resumes them", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm, cancel } = warmingHost();
    await act(async () => byLabel("New Chat")!.click());
    await settle(600);
    expect(prewarm).toHaveBeenCalledTimes(1);
    await act(async () => runMode("auto").click());
    await settle(40);
    expect(cancel).toHaveBeenCalledWith("reserved-1");
    await pickModel("Claude Opus");
    await settle(600);
    expect(prewarm, "no call while Auto is on").toHaveBeenCalledTimes(1);
    await act(async () => runMode("normal").click());
    await settle(600);
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm.mock.calls[1][0], "the cancelled reservation is not reused").not.toHaveProperty("reservedId");
  });

  it("F9: a Codex draft warms Codex; switching to Claude warms that instead", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm } = warmingHost();
    await act(async () => byLabel("New Chat")!.click());
    await pickModel("GPT Terra");
    await settle(700);
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(prewarm.mock.calls[0][0].overrides.model).toMatchObject({ harness: "codex" });
    await pickModel("Claude Sonnet");
    await settle(700);
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm.mock.calls[1][0]).toMatchObject({ reservedId: "reserved-1", overrides: { model: { harness: "claude", model: "sonnet" } } });
  });

  it("F9: a worktree draft warms nothing", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm } = warmingHost();
    await act(async () => byLabel("New Chat")!.click());
    const menu = container!.querySelector<HTMLButtonElement>('[aria-label^="Work mode:"]')!;
    await act(async () => menu.click());
    const isolated = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Work mode"] [role="menuitemradio"]')]
      .find(option => option.textContent === "Isolated worktree")!;
    await act(async () => isolated.click());
    await settle(700);
    expect(prewarm).not.toHaveBeenCalled();
  });

  it("F9: an agent draft warms nothing", async () => {
    claudeByDefault();
    await mount("demo-1");
    const { prewarm } = warmingHost();
    await act(async () => byLabel("New Chat")!.click());
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="Agent: None"]')!.click());
    const specialist = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Agent"] [role="menuitemradio"]')]
      .find(item => item.textContent !== "No agent")!;
    await act(async () => specialist.click());
    await settle(700);
    expect(prewarm).not.toHaveBeenCalled();
  });

  it("F11: in mock mode no reservation reaches the create", async () => {
    claudeByDefault();
    await mount("demo-1");
    const prewarm = vi.spyOn(bridgeApi, "prewarmChat");
    const configured = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await act(async () => byLabel("New Chat")!.click());
    await settle(600);
    expect(prewarm).toHaveBeenCalledTimes(1);
    await type(composerField()!, "start the work");
    await send();
    expect(configured).toHaveBeenCalledTimes(1);
    expect(configured.mock.calls[0][0]).not.toHaveProperty("reservedId");
  });

  it("F12: a rejected prewarm shows no error and Send still works", async () => {
    claudeByDefault();
    await mount("demo-1");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    vi.spyOn(bridgeApi, "prewarmChat").mockRejectedValue(new Error("prewarm exploded"));
    const configured = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    await act(async () => byLabel("New Chat")!.click());
    await settle(600);
    expect(container!.textContent).not.toContain("prewarm exploded");
    expect(debug, "the failure is logged").toHaveBeenCalled();
    await type(composerField()!, "start the work");
    await send();
    expect(configured).toHaveBeenCalledTimes(1);
    expect(configured.mock.calls[0][0]).not.toHaveProperty("reservedId");
  });

  it("F12: after a host without the method, the draft never asks again", async () => {
    claudeByDefault();
    await mount("demo-1");
    const prewarm = vi.spyOn(bridgeApi, "prewarmChat").mockResolvedValue({ outcome: "skipped", reason: "unavailable", unsupported: true });
    await act(async () => byLabel("New Chat")!.click());
    await settle(600);
    expect(prewarm).toHaveBeenCalledTimes(1);
    await pickModel("Claude Opus");
    await settle(700);
    expect(prewarm).toHaveBeenCalledTimes(1);
  });
});
