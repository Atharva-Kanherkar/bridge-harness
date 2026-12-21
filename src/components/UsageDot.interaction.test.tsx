// @vitest-environment jsdom
// The live dot: subscribes to the shared provider overviews, opens and closes
// its card, refreshes through the same interactive method the menu bar uses,
// and portals onto the composer frame so the card hangs from the composer.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { ProviderUsageOverviews } from "../protocol/generated/protocol";
import { ChatUsageDot } from "./UsageDot";

let container: HTMLDivElement;
let root: Root;
let listener: ((value: ProviderUsageOverviews) => void) | undefined;

const empty = { tokens: { status: "unavailable" as const }, costMicrousd: { status: "unavailable" as const }, models: [] };

function overviews(weekly: number, generatedAt = Math.floor(Date.now() / 1000)): ProviderUsageOverviews {
  // `generatedAt` orders pushes; the observation itself must never sit in the
  // future or the dot rightly treats it as not yet live.
  const observedAt = Math.min(generatedAt, Math.floor(Date.now() / 1000));
  return {
    schemaVersion: 1, generatedAt,
    providers: [{ schemaVersion: 1, generatedAt, provider: "codex", observedAt, coverage: "test", today: empty, month: empty, error: null,
      windows: [
        { id: "session", label: "5-hour", usedPercent: { value: 0, source: "reported", status: "current" }, resetsAt: generatedAt + 3600, windowMinutes: 300 },
        { id: "weekly", label: "Weekly", usedPercent: { value: weekly, source: "reported", status: "current" }, resetsAt: generatedAt + 86400, windowMinutes: 10080 },
      ] }],
  };
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  container.setAttribute("data-composer-frame", "");
  document.body.append(container);
  root = createRoot(container);
  listener = undefined;
  vi.spyOn(bridgeApi, "getProviderUsageOverviews").mockResolvedValue(overviews(63));
  vi.spyOn(bridgeApi, "onProviderUsageOverviews").mockImplementation(async handler => { listener = handler; return () => { listener = undefined; }; });
  vi.spyOn(bridgeApi, "refreshProviderUsageOverviews").mockResolvedValue(overviews(71, Math.floor(Date.now() / 1000) + 5));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function mount(props: Partial<React.ComponentProps<typeof ChatUsageDot>> = {}) {
  await act(async () => { root.render(<ChatUsageDot {...props} />); });
  await act(async () => { await Promise.resolve(); });
}

const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-controls="usage-dot-panel"]')!;
const panel = () => container.querySelector<HTMLElement>("#usage-dot-panel")!;

describe("ChatUsageDot", () => {
  it("loads the shared overviews and headlines the tightest window", async () => {
    await mount();
    expect(bridgeApi.getProviderUsageOverviews).toHaveBeenCalledTimes(1);
    expect(trigger().getAttribute("aria-label")).toBe("Open usage — healthy, 63% of Codex Weekly used");
  });

  it("opens on click, closes on Escape, and portals onto the composer frame", async () => {
    await mount();
    expect(panel().className).toContain("invisible");
    expect(panel().parentElement).toBe(container);
    await act(async () => { trigger().click(); });
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(panel().className).toContain("opacity-100");
    expect(panel().textContent).toContain("Weekly");
    expect(panel().textContent).toContain("63% used");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("in the sidebar rail, portals onto the document and opens upward from the trigger", async () => {
    await mount({ rail: true });
    const card = document.querySelector<HTMLElement>("#usage-dot-panel")!;
    expect(card.parentElement).toBe(document.body);
    expect(card.className).toContain("fixed");
    expect(card.className).not.toContain("bottom-full");
    await act(async () => { trigger().click(); });
    expect(card.className).toContain("opacity-100");
    expect(card.style.bottom).not.toBe("");
    // A click inside the portalled card does not dismiss it.
    await act(async () => { card.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
  });

  it("follows pushed overviews and refreshes through the interactive method", async () => {
    await mount();
    await act(async () => { listener?.(overviews(88, Math.floor(Date.now() / 1000) + 1)); });
    expect(trigger().getAttribute("aria-label")).toContain("elevated, 88%");
    await act(async () => { trigger().click(); });
    const refresh = panel().querySelector<HTMLButtonElement>('button[aria-label="Refresh usage"]')!;
    await act(async () => { refresh.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(bridgeApi.refreshProviderUsageOverviews).toHaveBeenCalledTimes(1);
    // The refresh result is the newest snapshot, so it replaces the push.
    expect(trigger().getAttribute("aria-label")).toContain("71%");
  });

  it("keeps a refreshed snapshot when an older event arrives late", async () => {
    await mount();
    const base = Math.floor(Date.now() / 1000);
    vi.mocked(bridgeApi.refreshProviderUsageOverviews).mockResolvedValue(overviews(71, base + 5));
    await act(async () => { trigger().click(); });
    await act(async () => { panel().querySelector<HTMLButtonElement>('button[aria-label="Refresh usage"]')!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(trigger().getAttribute("aria-label")).toContain("71%");
    await act(async () => { listener?.(overviews(20, base + 4)); });
    expect(trigger().getAttribute("aria-label")).toContain("71%");
  });

  it("accepts a current pushed reading between the meter clock's 30-second ticks", async () => {
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await mount();
    wallClock.mockReturnValue(1_800_000_002_000);
    await act(async () => { listener?.(overviews(88)); });
    expect(trigger().getAttribute("aria-label")).toContain("elevated, 88%");
  });

  it("shows a failed initial load instead of loading forever, and clears it when a snapshot arrives", async () => {
    vi.mocked(bridgeApi.getProviderUsageOverviews).mockRejectedValue(new Error("Usage unavailable"));
    await mount();
    await act(async () => { trigger().click(); });
    expect(panel().textContent).not.toContain("Loading usage");
    expect(panel().querySelector('[role="alert"]')!.textContent).toContain("Usage unavailable");
    await act(async () => { listener?.(overviews(63)); });
    expect(panel().querySelector('[role="alert"]')).toBeNull();
    expect(panel().textContent).toContain("63% used");
  });

  it("reports a failed refresh and keeps the last reading", async () => {
    vi.mocked(bridgeApi.refreshProviderUsageOverviews).mockRejectedValue(new Error("Codex account refresh timed out. Try again."));
    await mount();
    await act(async () => { trigger().click(); });
    await act(async () => { panel().querySelector<HTMLButtonElement>('button[aria-label="Refresh usage"]')!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(panel().querySelector('[role="alert"]')!.textContent).toBe("Codex account refresh timed out. Try again.");
    expect(panel().textContent).toContain("63% used");
    expect(panel().querySelector<HTMLButtonElement>('button[aria-label="Refresh usage"]')!.disabled).toBe(false);
  });

  it("puts Refresh beside a provider's error so the fix stays in the card", async () => {
    const failed = overviews(63);
    const now = failed.generatedAt;
    failed.providers.push({ schemaVersion: 1, generatedAt: now, provider: "opencode", observedAt: null, coverage: "test", today: empty, month: empty, windows: [],
      error: "OpenCode Go rejected the saved sign-in. Run opencode auth login, or save a new Go API key in Menu Bar settings." });
    vi.mocked(bridgeApi.getProviderUsageOverviews).mockResolvedValue(failed);
    vi.spyOn(bridgeApi, "getMenuBarSettings").mockResolvedValue({ ...await bridgeApi.getMenuBarSettings(), opencodeEnabled: true });
    let finish!: (value: ProviderUsageOverviews) => void;
    vi.mocked(bridgeApi.refreshProviderUsageOverviews).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await mount();
    await act(async () => { trigger().click(); });
    const codex = panel().querySelector<HTMLElement>('section[aria-label="Codex usage"]')!;
    const opencode = panel().querySelector<HTMLElement>('section[aria-label="OpenCode usage"]')!;
    expect(codex.textContent).not.toContain("Refresh");
    expect(opencode.textContent).toContain("rejected the saved sign-in");
    const inline = [...opencode.querySelectorAll("button")].find(button => button.textContent === "Refresh")!;
    await act(async () => { inline.click(); });
    expect(bridgeApi.refreshProviderUsageOverviews).toHaveBeenCalledTimes(1);
    expect(inline.disabled).toBe(true);
    expect(inline.textContent).toBe("Refresh");
    expect(inline.getAttribute("aria-busy")).toBe("true");
    await act(async () => { finish(overviews(71, now + 5)); });
    expect(panel().querySelector('section[aria-label="OpenCode usage"]')).toBeNull();
  });

  it("says a provider's limits are off and turns them on from the card", async () => {
    const withClaude = overviews(63);
    const now = withClaude.generatedAt;
    withClaude.providers.push({ schemaVersion: 1, generatedAt: now, provider: "claude", observedAt: null, coverage: "test", today: empty, month: empty, windows: [], error: null });
    vi.mocked(bridgeApi.getProviderUsageOverviews).mockResolvedValue(withClaude);
    const saved = await bridgeApi.getMenuBarSettings();
    const off = { ...saved, claudeEnabled: false, refreshSeconds: 900 };
    vi.spyOn(bridgeApi, "getMenuBarSettings").mockResolvedValue(off);
    const save = vi.spyOn(bridgeApi, "saveMenuBarSettings").mockImplementation(async value => value);
    vi.mocked(bridgeApi.refreshProviderUsageOverviews).mockResolvedValue({ ...withClaude, generatedAt: now + 5 });
    await mount();
    await act(async () => { trigger().click(); });
    const claude = () => panel().querySelector<HTMLElement>('section[aria-label="Claude usage"]')!;
    expect(claude().textContent).toContain("Limits are off. Turn them on to read them through Claude Code.");
    expect(claude().textContent).not.toContain("No quota reported yet");
    // Codex is on: no switch on its row.
    expect(panel().querySelector('section[aria-label="Codex usage"]')!.textContent).not.toContain("Turn on");
    const turnOn = [...claude().querySelectorAll("button")].find(button => button.textContent === "Turn on")!;
    await act(async () => { turnOn.click(); });
    await act(async () => { await Promise.resolve(); });
    // Only the switch changes; the person's other choices are kept.
    expect(save).toHaveBeenCalledWith({ ...off, claudeEnabled: true });
    expect(bridgeApi.refreshProviderUsageOverviews).toHaveBeenCalledTimes(1);
    expect(claude().textContent).not.toContain("Limits are off");
    expect(claude().textContent).toContain("No quota reported yet");
  });

  it("offers Turn on in an Antigravity row whose limits are off", async () => {
    const rows = overviews(63);
    rows.providers.push({ schemaVersion: 1, generatedAt: rows.generatedAt, provider: "antigravity", observedAt: null, coverage: "test", today: empty, month: empty, windows: [], error: null });
    vi.mocked(bridgeApi.getProviderUsageOverviews).mockResolvedValue(rows);
    const save = vi.spyOn(bridgeApi, "saveMenuBarSettings").mockImplementation(async value => value);
    await mount();
    await act(async () => { trigger().click(); });
    const row = panel().querySelector<HTMLElement>('section[aria-label="Antigravity usage"]')!;
    expect(row.textContent).toContain("at most every 15 minutes");
    await act(async () => { [...row.querySelectorAll("button")].find(button => button.textContent === "Turn on")!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ antigravityEnabled: true }));
  });

  it("never claims limits are off when the settings cannot be read", async () => {
    const withClaude = overviews(63);
    withClaude.providers.push({ schemaVersion: 1, generatedAt: withClaude.generatedAt, provider: "claude", observedAt: null, coverage: "test", today: empty, month: empty, windows: [], error: null });
    vi.mocked(bridgeApi.getProviderUsageOverviews).mockResolvedValue(withClaude);
    vi.spyOn(bridgeApi, "getMenuBarSettings").mockRejectedValue(new Error("daemon starting"));
    await mount();
    await act(async () => { trigger().click(); });
    const claude = panel().querySelector<HTMLElement>('section[aria-label="Claude usage"]')!;
    expect(claude.textContent).toContain("No quota reported yet");
    expect(claude.textContent).not.toContain("Limits are off");
  });

  it("drops an older push instead of letting it overwrite a newer reading", async () => {
    await mount();
    await act(async () => { listener?.(overviews(20, 1)); });
    expect(trigger().getAttribute("aria-label")).toContain("63%");
  });

  it("routes Open Usage and closes the card", async () => {
    const onOpenUsage = vi.fn();
    await mount({ onOpenUsage });
    await act(async () => { trigger().click(); });
    const open = [...panel().querySelectorAll("button")].find(button => button.textContent?.includes("Open Usage"))!;
    await act(async () => { open.click(); });
    expect(onOpenUsage).toHaveBeenCalledTimes(1);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("requires confirmation before sending one reset request", async () => {
    const value = overviews(6);
    value.providers[0].account = "dev@example.test";
    value.providers[0].resetCredits = { availableCount: 1, detailsKnown: true, nextExpiresAt: null, credits: [{
      id: "credit-1", title: "Banked reset", expiresAt: null, grantedAt: null,
      clears: ["session", "weekly"], usableNow: true, requiresLimit: false, program: null,
    }] };
    vi.mocked(bridgeApi.getProviderUsageOverviews).mockResolvedValue(value);
    const redeem = vi.spyOn(bridgeApi, "redeemProviderUsageReset").mockResolvedValue({ outcome: "reset", resetsLeft: 0, cleared: ["session", "weekly"], weeklyResetsAt: null, cooldownUntil: null });
    await mount();
    await act(async () => { trigger().click(); });
    expect(panel().textContent).toContain("1 reset banked");
    await act(async () => { [...panel().querySelectorAll("button")].find(button => button.textContent === "Use reset")!.click(); });
    expect(redeem).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("94% of your weekly limit left");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')!;
    await act(async () => { [...dialog.querySelectorAll("button")].find(button => button.textContent === "Use reset")!.click(); });
    expect(redeem).toHaveBeenCalledTimes(1);
    expect(redeem.mock.calls[0][0]).toMatchObject({ provider: "codex", creditId: "credit-1" });
    expect(redeem.mock.calls[0][0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });
});
