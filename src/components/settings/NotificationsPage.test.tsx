// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ATTENTION_SETTINGS, readAttentionSettings } from "../../attentionSettings";
import { NotificationsPage } from "./NotificationsPage";
import { filterSettingsRows, SETTINGS_ROWS } from "./settingsSearch";

const playAttentionSound = vi.hoisted(() => vi.fn());
vi.mock("../../attentionSound", () => ({ playAttentionSound }));
const banners = vi.hoisted(() => ({
  permission: null as null | { status: "allowed" | "off" | "notAsked" | "unavailable"; appName: string },
  ask: vi.fn(),
  openSettings: vi.fn(),
  sendTest: vi.fn(),
}));
vi.mock("../../useBannerPermission", () => ({ useBannerPermission: () => banners }));

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } },
  });
  playAttentionSound.mockReset();
  banners.permission = null;
  banners.ask.mockReset();
  banners.openSettings.mockReset();
  banners.sendTest.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root?.render(<NotificationsPage />); });
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
});

const control = (label: string) => host!.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement & HTMLInputElement;

describe("NotificationsPage", () => {
  it("shows toast, banner and sound switches for each kind, set from the defaults", () => {
    for (const kind of ["Needs you", "An agent asks for you", "A result is waiting", "Turn failed", "Turn completed"]) {
      for (const channel of ["Toast", "Banner", "Sound"]) expect(control(`${channel} for ${kind}`), `${channel} for ${kind}`).toBeTruthy();
    }
    expect(control("Sound for Needs you").getAttribute("aria-checked")).toBe("true");
    expect(control("Sound for Turn completed").getAttribute("aria-checked")).toBe("false");
  });

  it("writes a toggle and shows it", async () => {
    await act(async () => { control("Toast for Turn completed").click(); });
    expect(readAttentionSettings().kinds.finished.toast).toBe(false);
    expect(control("Toast for Turn completed").getAttribute("aria-checked")).toBe("false");
    expect(readAttentionSettings().kinds.needsYou).toEqual(DEFAULT_ATTENTION_SETTINGS.kinds.needsYou);
  });

  it("previews a kind's sound", async () => {
    await act(async () => { control("Play the Needs you sound").click(); });
    expect(playAttentionSound).toHaveBeenCalledWith("needsYou");
  });

  it("turns quiet hours on and sets their times", async () => {
    // Nothing to set until it is on, so the times are not there.
    expect(control("Quiet hours start")).toBeNull();
    await act(async () => { control("Quiet hours").click(); });
    expect(readAttentionSettings().quietHours.enabled).toBe(true);
    const start = control("Quiet hours start");
    expect(start.disabled).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(start, "21:30");
      start.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(readAttentionSettings().quietHours.start).toBe("21:30");
  });

  it("is found by the settings search", () => {
    const hits = filterSettingsRows("quiet hours", SETTINGS_ROWS);
    expect(hits.some(group => group.page === "notifications")).toBe(true);
  });

  describe("banners from macOS", () => {
    const row = () => host!.querySelector('[data-settings-row="macos-banners"]');
    const button = (name: string) => [...row()!.querySelectorAll("button")].find(candidate => candidate.textContent === name);
    const show = async (status: "allowed" | "off" | "notAsked" | "unavailable", appName = "Bridge") => {
      banners.permission = { status, appName };
      await act(async () => { root?.render(<NotificationsPage />); });
    };

    it("is absent until the macOS shell says whether it shows banners", () => {
      expect(row()).toBeNull();
    });

    it("says when macOS turned them off, under the name System Settings uses, and opens it", async () => {
      await show("off", "Bridge (dev)");
      expect(row()!.textContent).toContain("Off");
      expect(row()!.textContent).toContain("Turned off for Bridge (dev) in System Settings");
      await act(async () => { button("Open System Settings")!.click(); });
      expect(banners.openSettings).toHaveBeenCalledOnce();
    });

    it("asks macOS when it never has", async () => {
      await show("notAsked");
      await act(async () => { button("Allow banners")!.click(); });
      expect(banners.ask).toHaveBeenCalledOnce();
    });

    it("sends a test banner once they are on", async () => {
      await show("allowed");
      expect(row()!.textContent).toContain("fullscreen ones included");
      await act(async () => { button("Send test banner")!.click(); });
      expect(banners.sendTest).toHaveBeenCalledOnce();
    });

    it("offers nothing to press when no center answers", async () => {
      await show("unavailable");
      expect(row()!.querySelectorAll("button")).toHaveLength(0);
    });
  });
});
