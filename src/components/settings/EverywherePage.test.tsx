// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { bridgeApi } from "../../api";
import type { AdapterDescriptor } from "../../types";
import type {
  EverywhereConnector, EverywhereOverview, EverywhereSettings, EverywhereSettingsSnapshot,
} from "../../protocol/generated/protocol";
import { EverywherePage } from "./EverywherePage";

let container: HTMLDivElement;
let root: Root;

const baseSettings = (): EverywhereSettings => ({
  enabled: true, provider: "claude", model: "haiku", tabTwice: true, askEnabled: true, askIncludeFrontApp: true,
  hideFromScreenShare: true, captureLevel: "shared", defaultAccess: "suggest", pauseMs: 500, paused: false, pausedUntil: null,
  showEdgeHandle: true, apps: [], connectorLookups: "ask", connectors: [],
});

const snapshot = (settings = baseSettings()): EverywhereSettingsSnapshot => ({
  configured: true,
  settings,
  policy: { hardSkippedBundles: ["com.1password.1password"], defaultOffBundles: ["com.apple.Terminal"], defaultOffPrefixes: [], privateWindowPatterns: [] },
  knownApps: [
    { bundleId: "com.apple.mail", name: "Mail", access: settings.apps.find(rule => rule.bundleId === "com.apple.mail")?.access ?? "suggest", reason: "default", lastSeenAt: new Date(Date.now() - 120_000).toISOString() },
    { bundleId: "com.apple.Terminal", name: "Terminal", access: "off", reason: "code_or_terminal", lastSeenAt: null },
    { bundleId: "com.1password.1password", name: "1Password", access: "skip", reason: "password_manager", lastSeenAt: null },
  ],
});

const overview: EverywhereOverview = {
  today: { suggested: 42, accepted: 23, partial: 4, dismissed: 15, written: 6, asked: 5, charsAccepted: 1834, acceptanceRateBps: 6429, medianLatencyMs: 980 },
  week: { suggested: 268, accepted: 141, partial: 22, dismissed: 105, written: 31, asked: 24, charsAccepted: 11_920, acceptanceRateBps: 6082, medianLatencyMs: 1010 },
  recent: [{ id: "a1", kind: "continue", appName: "Mail", bundleId: "com.apple.mail", createdAt: new Date(Date.now() - 300_000).toISOString(), outcome: "accepted", preview: " $4,180.00, due December 15.", sources: ["Numbers", "Bridge memory"], latencyMs: 940 }],
  apps: [],
  sessionsToday: 2,
};

const connectors: EverywhereConnector[] = [
  { harness: "claude", server: "claude.ai Linear", displayName: "Linear", family: "linear", status: "connected", usable: true, enabled: true, readOnly: true, reason: null },
  { harness: "codex", server: "notion", displayName: "Notion", family: "notion", status: "connected", usable: false, enabled: false, readOnly: false, reason: "Codex cannot be held to read-only tools. Turn on Codex connectors to let Ask use it, at your own risk." },
];

const claude = { id: "claude", label: "Claude", available: true, models: [{ id: "haiku", label: "Haiku" }, { id: "sonnet", label: "Sonnet" }] } as unknown as AdapterDescriptor;

let save: MockInstance<typeof bridgeApi.saveEverywhereSettings>;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(bridgeApi, "getEverywhereSettings").mockResolvedValue(snapshot());
  vi.spyOn(bridgeApi, "getEverywhereOverview").mockResolvedValue(overview);
  vi.spyOn(bridgeApi, "listEverywhereConnectors").mockImplementation(async () => ({ lookups: "ask", connectors }));
  vi.spyOn(bridgeApi, "everywhereNativeStatus").mockResolvedValue({ supported: true, accessibility: true, screenRecording: true, running: true, lastTry: null });
  save = vi.spyOn(bridgeApi, "saveEverywhereSettings").mockImplementation(async next => snapshot(next));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function render() {
  await act(async () => { root.render(<EverywherePage adapters={[claude]} onError={() => {}} />); });
  await act(async () => { await Promise.resolve(); });
}

function switchNamed(label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`);
  if (!found) throw new Error(`no ${label} switch`);
  return found;
}

async function click(element: HTMLElement) {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

function buttonNamed(text: string, scope: ParentNode = container): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === text);
  if (!found) throw new Error(`no ${text} button`);
  return found;
}

/** Open a kit select and pick the option whose label starts with `text`. */
async function choose(label: string, text: string) {
  const trigger = container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!trigger) throw new Error(`no ${label} select`);
  await act(async () => { trigger.click(); });
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent?.startsWith(text));
  if (!option) throw new Error(`no ${text} option in ${label}`);
  await act(async () => {
    option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    option.click();
  });
}

const lastSaved = (): EverywhereSettings => save.mock.calls.at(-1)![0];

describe("Settings → Everywhere", () => {
  it("renders today's numbers and recent suggestions with their sources", async () => {
    await render();
    const numbers = container.querySelector('[aria-label="Today\'s numbers"]')!.textContent;
    expect(numbers).toContain("42");
    expect(numbers).toContain("64%");
    expect(numbers).toContain("268 this week");
    expect(numbers).toContain("980 ms");
    expect(container.textContent).toContain("Suggestion in Mail");
    expect(container.textContent).toContain("$4,180.00, due December 15.");
    expect(container.textContent).toContain("From Numbers and Bridge memory");
    expect(container.textContent).toContain("2 work sessions today");
    expect(container.textContent).toContain("Last 7 days: 268 suggestions, 61% accepted");
  });

  it("keeps Appshots off by default, and turns it on without turning on Everywhere", async () => {
    vi.mocked(bridgeApi.everywhereNativeStatus).mockResolvedValue({ supported: true, accessibility: true, screenRecording: false, running: false, lastTry: null });
    vi.mocked(bridgeApi.getEverywhereSettings).mockResolvedValue(snapshot({ ...baseSettings(), enabled: false }));
    const request = vi.spyOn(bridgeApi, "requestEverywhereScreenRecording").mockResolvedValue({ supported: true, accessibility: true, screenRecording: true, running: false, lastTry: null });
    await render();
    expect(switchNamed("Appshots").getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).not.toContain("Screen Recording");
    expect(request).not.toHaveBeenCalled();

    await click(switchNamed("Appshots"));
    expect(lastSaved().appshots).toBe(true);
    expect(lastSaved().enabled).toBe(false);
    expect(container.textContent).toContain("Without it, an appshot carries only the window's text.");
    await click(buttonNamed("Allow"));
    expect(request).toHaveBeenCalledOnce();
    await choose("Appshot destination", "New chat");
    expect(lastSaved().appshotDestination).toBe("new_chat");
  });

  it("persists the main switch and the keys", async () => {
    await render();
    await click(switchNamed("Tab twice"));
    expect(lastSaved().tabTwice).toBe(false);
    await click(switchNamed("Ask"));
    expect(lastSaved().askEnabled).toBe(false);
    await choose("Wait before suggesting", "800 ms");
    expect(lastSaved().pauseMs).toBe(800);
    await click(switchNamed("Bridge Everywhere"));
    expect(lastSaved().enabled).toBe(false);
    expect(container.textContent).toContain("Off");
  });

  it("saves what is remembered and each app's access, and never offers the skipped ones", async () => {
    await render();
    await choose("What Everywhere remembers", "Text from every app");
    expect(lastSaved().captureLevel).toBe("everything");
    await choose("Mail access", "Suggest and remember");
    expect(lastSaved().apps).toEqual([{ bundleId: "com.apple.mail", name: "Mail", access: "remember" }]);
    expect(container.textContent).toContain("Terminals and code editors start off");
    expect(container.querySelector('[aria-label="1Password access"]')).toBeNull();
    expect(container.textContent).toContain("Never read");
    await click(switchNamed("Hide in screen shares"));
    expect(lastSaved().hideFromScreenShare).toBe(false);
  });

  it("saves connector switches and the lookup mode, and says why a connector cannot be read", async () => {
    await render();
    expect(container.textContent).toContain("Codex cannot be held to read-only tools");
    expect(switchNamed("Use Notion").disabled).toBe(true);
    await click(switchNamed("Read Linear"));
    expect(lastSaved().connectors).toEqual([{ harness: "claude", server: "claude.ai Linear", enabled: false }]);
    await choose("Read connectors", "When you ask or write");
    expect(lastSaved().connectorLookups).toBe("ask_and_write");
    const check = vi.mocked(bridgeApi.listEverywhereConnectors);
    await click(buttonNamed("Check again"));
    expect(check).toHaveBeenLastCalledWith(true);
  });

  it("asks before letting Ask use Codex's connectors, which start off and are marked All tools", async () => {
    // As the host does: Codex's rows become usable once Codex is allowed.
    vi.mocked(bridgeApi.listEverywhereConnectors).mockImplementation(async () => {
      const allowed = save.mock.calls.at(-1)?.[0].unrestrictedHarnesses?.includes("codex") ?? false;
      return { lookups: "ask", connectors: connectors.map(row => row.harness === "codex" && allowed ? { ...row, usable: true, reason: null } : row) };
    });
    await render();
    expect(container.textContent).toContain("All tools");
    expect(switchNamed("Use Notion").getAttribute("aria-checked")).toBe("false");

    await click(switchNamed("Use Codex connectors"));
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog().textContent).toContain("Let Ask use Codex's connectors?");
    expect(dialog().textContent).toContain("send, change or delete");
    await click(buttonNamed("Cancel", dialog()));
    expect(save).not.toHaveBeenCalled();

    await click(switchNamed("Use Codex connectors"));
    await click(buttonNamed("Turn on at my own risk", dialog()));
    expect(lastSaved().unrestrictedHarnesses).toEqual(["codex"]);
    expect(container.textContent).toContain("Ask may use any of its tools");
    await click(switchNamed("Use Notion"));
    expect(lastSaved().connectors).toEqual([{ harness: "codex", server: "notion", enabled: true }]);

    // Taking it back needs no confirmation.
    await click(switchNamed("Use Codex connectors"));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(lastSaved().unrestrictedHarnesses).toEqual([]);
  });

  it("asks before deleting history", async () => {
    const remove = vi.spyOn(bridgeApi, "deleteEverywhereHistory").mockResolvedValue({ sessions: 3, activity: 40, assists: 12, samples: 2 });
    await render();
    await click(buttonNamed("Delete all"));
    expect(document.body.textContent).toContain("Delete all Everywhere history?");
    expect(remove).not.toHaveBeenCalled();
    await click(buttonNamed("Delete", document.querySelector('[role="dialog"]')!));
    expect(remove).toHaveBeenCalledWith({ kind: "all" });
  });

  it("opens the practice field through the shell and asks for Accessibility when it is missing", async () => {
    const practice = vi.spyOn(bridgeApi, "openEverywherePractice").mockResolvedValue();
    const request = vi.spyOn(bridgeApi, "requestEverywhereAccess").mockResolvedValue({ supported: true, accessibility: true, screenRecording: true, running: true, lastTry: null });
    vi.mocked(bridgeApi.everywhereNativeStatus).mockResolvedValue({ supported: true, accessibility: false, screenRecording: false, running: false, lastTry: null });
    await render();
    expect(container.textContent).toContain("Needs Accessibility");
    await click(buttonNamed("Open practice field"));
    expect(practice).toHaveBeenCalledOnce();
    await click(buttonNamed("Allow"));
    expect(request).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Needs Accessibility");
  });

  it("shows the last try under the status line and follows it while the page is open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      expect(container.textContent).toContain("Last try");
      expect(container.textContent).toContain("Nothing yet. Type in another app, then pause.");

      vi.mocked(bridgeApi.everywhereNativeStatus).mockResolvedValue({
        supported: true, accessibility: true, screenRecording: true, running: true,
        lastTry: { app: "Mail", outcome: "no_caret", detail: null, atMs: Date.now() - 120_000 },
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(container.textContent).toContain("Mail · caret position unknown · 2m ago");

      vi.mocked(bridgeApi.everywhereNativeStatus).mockResolvedValue({
        supported: true, accessibility: true, screenRecording: true, running: true,
        lastTry: { app: "Slack", outcome: "error", detail: "rate_limit", atMs: Date.now() },
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(container.textContent).toContain("Slack · error: rate_limit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no last try where there is no native layer or Everywhere is off", async () => {
    vi.mocked(bridgeApi.everywhereNativeStatus).mockResolvedValue({ supported: false, accessibility: false, screenRecording: false, running: false, lastTry: null });
    await render();
    expect(container.textContent).not.toContain("Last try");

    act(() => root.unmount());
    root = createRoot(container);
    vi.mocked(bridgeApi.everywhereNativeStatus).mockResolvedValue({
      supported: true, accessibility: true, screenRecording: true, running: false,
      lastTry: { app: "Mail", outcome: "suggested", detail: null, atMs: Date.now() },
    });
    vi.mocked(bridgeApi.getEverywhereSettings).mockResolvedValue(snapshot({ ...baseSettings(), enabled: false }));
    await render();
    expect(container.textContent).toContain("Off");
    expect(container.textContent).not.toContain("Last try");
  });

  it("follows a pause the edge handle saved and an Accessibility grant made in System Settings", async () => {
    let changed = () => {};
    const stop = vi.fn();
    vi.spyOn(bridgeApi, "onEverywhereSettingsChanged").mockImplementation(async handler => { changed = handler; return stop; });
    vi.mocked(bridgeApi.everywhereNativeStatus).mockResolvedValue({ supported: true, accessibility: false, screenRecording: false, running: false, lastTry: null });
    await render();
    expect(container.textContent).toContain("Needs Accessibility");

    vi.mocked(bridgeApi.everywhereNativeStatus).mockResolvedValue({ supported: true, accessibility: true, screenRecording: true, running: true, lastTry: null });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(container.textContent).not.toContain("Needs Accessibility");

    const until = new Date(Date.now() + 60 * 60_000).toISOString();
    vi.mocked(bridgeApi.getEverywhereSettings).mockResolvedValue(snapshot({ ...baseSettings(), paused: true, pausedUntil: until }));
    await act(async () => { changed(); });
    expect(container.textContent).toContain("Paused until");
    expect(save).not.toHaveBeenCalled();

    await act(async () => { root.unmount(); });
    root = createRoot(container);
    expect(stop).toHaveBeenCalledOnce();
  });
});
