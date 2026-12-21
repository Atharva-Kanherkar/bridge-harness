// @vitest-environment jsdom
// The once-per-agent prompt: asks when a Cursor or Antigravity chat opens with
// that agent's limits off, turns them on in place, and never asks again.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { MenuBarSettings } from "../protocol/generated/protocol";
import { LimitsPrompt } from "./LimitsPrompt";

let container: HTMLDivElement;
let root: Root;
let settings: MenuBarSettings;

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  settings = { ...await bridgeApi.getMenuBarSettings(), cursorEnabled: false, antigravityEnabled: false };
  vi.spyOn(bridgeApi, "getMenuBarSettings").mockImplementation(async () => settings);
  vi.spyOn(bridgeApi, "saveMenuBarSettings").mockImplementation(async value => { settings = value; return value; });
  vi.spyOn(bridgeApi, "refreshProviderUsageOverviews").mockResolvedValue(null);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function remount() {
  act(() => root.unmount());
  root = createRoot(container);
}

async function mount(harness: string | null) {
  await act(async () => { root.render(<LimitsPrompt harness={harness} />); });
  await act(async () => { await Promise.resolve(); });
}

const dialog = () => document.querySelector<HTMLElement>('[aria-label^="Show "][role="dialog"], [role="dialog"][aria-label^="Show "]');
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text);

describe("LimitsPrompt", () => {
  it("asks on a Cursor chat and turns its limits on from the prompt", async () => {
    await mount("cursor");
    expect(dialog()?.textContent).toContain("See your Cursor limits in Bridge?");
    expect(dialog()?.textContent).toContain("Cursor desktop sign-in");
    await act(async () => { button("Turn on")!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(bridgeApi.saveMenuBarSettings).toHaveBeenCalledWith(expect.objectContaining({ cursorEnabled: true, antigravityEnabled: false }));
    expect(bridgeApi.refreshProviderUsageOverviews).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    expect(localStorage.getItem("bridge.limitsPrompt.cursor")).toBe("on");
  });

  it("asks on an Antigravity chat, and Not now is remembered", async () => {
    await mount("antigravity-acp");
    expect(dialog()?.textContent).toContain("Antigravity");
    expect(dialog()?.textContent).toContain("at most every 15 minutes");
    await act(async () => { button("Not now")!.click(); });
    expect(bridgeApi.saveMenuBarSettings).not.toHaveBeenCalled();
    expect(localStorage.getItem("bridge.limitsPrompt.antigravity")).toBe("later");
    remount();
    await mount("antigravity-acp");
    expect(dialog()).toBeNull();
  });

  it("stays silent for agents read by default, limits already on, and unknown settings", async () => {
    await mount("claude");
    expect(dialog()).toBeNull();
    settings = { ...settings, cursorEnabled: true };
    remount();
    await mount("cursor");
    expect(dialog()).toBeNull();
    vi.mocked(bridgeApi.getMenuBarSettings).mockRejectedValue(new Error("daemon starting"));
    remount();
    await mount("antigravity-acp");
    expect(dialog()).toBeNull();
  });
});
