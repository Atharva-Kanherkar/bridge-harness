// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Companion, CompanionList, CompanionPairing, CompanionSettings } from "../../protocol/generated/protocol";
import { IphonePage, PAIRING_POLL_MS, type IphoneApi } from "./IphonePage";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const SETTINGS: CompanionSettings = { notifications: true, limits: true, notifyKinds: ["needs_you", "posted", "failed", "finished", "escalation"] };
const PHONE: Companion = {
  id: "cmp_1",
  name: "Ada's iPhone",
  platform: "ios",
  model: "iPhone17,1",
  pairedAt: new Date(Date.now() - 86_400_000).toISOString(),
  notifications: true,
  liveActivity: true,
};
const PAIRING: CompanionPairing = {
  url: "bridge-companion://pair?v=1&cloud=https%3A%2F%2Fcloud.example&hub=h&code=c",
  qr: ["1110", "1010", "1110", "0001"],
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
};

function host(initial: CompanionList) {
  let list = initial;
  const api = {
    listCompanions: vi.fn(async () => list),
    beginCompanionPairing: vi.fn(async () => PAIRING),
    removeCompanion: vi.fn(async (id: string) => {
      list = { ...list, companions: list.companions.filter(c => c.id !== id) };
      return list;
    }),
    saveCompanionSettings: vi.fn(async (settings: CompanionSettings) => settings),
    sendCompanionTest: vi.fn(async () => ({ companions: list.companions.length, delivered: list.companions.length })),
    onAccountChanged: vi.fn(async () => () => undefined),
  };
  return { api, set: (next: CompanionList) => { list = next; } };
}

async function mount(initial: CompanionList, onOpenAccount?: () => void) {
  const fake = host(initial);
  await act(async () => {
    root.render(<IphonePage api={fake.api as unknown as IphoneApi} onOpenAccount={onOpenAccount} />);
  });
  await act(async () => { await Promise.resolve(); });
  return fake;
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find(candidate =>
    candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label) as HTMLButtonElement | undefined;
}

function switchFor(label: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`no switch ${label}`);
  return found;
}

it("signed out, says why and offers the Account page, and pairs nothing", async () => {
  const openAccount = vi.fn();
  const { api } = await mount({ available: false, reason: "Sign in to Bridge to connect your iPhone.", companions: [], settings: SETTINGS }, openAccount);
  expect(container.textContent).toContain("Sign in to Bridge to connect your iPhone.");
  expect(button("Connect iPhone")).toBeUndefined();
  expect(button("Send test")).toBeUndefined();
  await act(async () => button("Open Account")?.click());
  expect(openAccount).toHaveBeenCalledTimes(1);
  expect(api.beginCompanionPairing).not.toHaveBeenCalled();
});

it("shows a QR code, and closes it when a new iPhone pairs", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const fake = await mount({ available: true, companions: [], settings: SETTINGS });
  expect(container.textContent).toContain("No iPhone connected yet");
  await act(async () => button("Connect iPhone")?.click());
  const qr = container.querySelector('svg[aria-label="Pairing code for Bridge for iPhone"]');
  expect(qr).toBeTruthy();
  // Three dark modules in the first row, two in the second: one square path each.
  expect(qr?.querySelector("path")?.getAttribute("d")?.match(/M/g)).toHaveLength(9);
  expect(container.textContent).toContain("Expires in 10:00");

  await act(async () => { vi.advanceTimersByTime(1_000); });
  expect(container.textContent).toContain("Expires in 9:59");

  fake.set({ available: true, companions: [PHONE], settings: SETTINGS });
  await act(async () => { vi.advanceTimersByTime(PAIRING_POLL_MS); });
  await act(async () => { await Promise.resolve(); });
  expect(container.querySelector('svg[aria-label="Pairing code for Bridge for iPhone"]')).toBeNull();
  expect(container.textContent).toContain("Ada's iPhone is connected.");
  expect(container.textContent).toContain("Ada's iPhone");
});

it("offers a new code once one expires", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const fake = await mount({ available: true, companions: [], settings: SETTINGS });
  fake.api.beginCompanionPairing.mockResolvedValueOnce({ ...PAIRING, expiresAt: new Date(Date.now() + 2_000).toISOString() });
  await act(async () => button("Connect iPhone")?.click());
  await act(async () => { vi.advanceTimersByTime(3_000); });
  expect(container.textContent).toContain("This code expired.");
  expect(button("Copy link")?.disabled).toBe(true);
  await act(async () => button("New code")?.click());
  expect(fake.api.beginCompanionPairing).toHaveBeenCalledTimes(2);
  expect(container.querySelector('svg[aria-label="Pairing code for Bridge for iPhone"]')).toBeTruthy();
});

it("shows why pairing could not start", async () => {
  const fake = await mount({ available: true, companions: [], settings: SETTINGS });
  fake.api.beginCompanionPairing.mockRejectedValueOnce("Bridge Cloud is not set up to reach iPhones yet.");
  await act(async () => button("Connect iPhone")?.click());
  expect(container.querySelector("[role=alert]")?.textContent).toBe("Bridge Cloud is not set up to reach iPhones yet.");
  expect(button("Connect iPhone")?.disabled).toBe(false);
});

it("removes an iPhone after a confirm", async () => {
  const fake = await mount({ available: true, companions: [PHONE], settings: SETTINGS });
  expect(container.textContent).toContain("Paired");
  expect(container.textContent).toContain("Live Activity on");
  await act(async () => button("Remove Ada's iPhone")?.click());
  expect(document.body.textContent).toContain("Remove Ada's iPhone?");
  expect(fake.api.removeCompanion).not.toHaveBeenCalled();
  const dialog = document.querySelector<HTMLElement>("[role=dialog]");
  const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(candidate => candidate.textContent?.trim() === "Remove");
  await act(async () => confirm?.click());
  expect(fake.api.removeCompanion).toHaveBeenCalledWith("cmp_1");
  expect(container.textContent).toContain("Ada's iPhone is no longer connected.");
  expect(button("Remove Ada's iPhone")).toBeUndefined();
});

it("saves each switch, and puts one back that failed to save", async () => {
  const fake = await mount({ available: true, companions: [PHONE], settings: SETTINGS });
  await act(async () => switchFor("Turn completed on iPhone").click());
  expect(fake.api.saveCompanionSettings).toHaveBeenLastCalledWith({ ...SETTINGS, notifyKinds: ["needs_you", "posted", "failed", "escalation"] });
  await act(async () => switchFor("Agent limits on the Dynamic Island").click());
  expect(fake.api.saveCompanionSettings).toHaveBeenLastCalledWith({ notifications: true, limits: false, notifyKinds: ["needs_you", "posted", "failed", "escalation"] });

  fake.api.saveCompanionSettings.mockRejectedValueOnce("The database is busy.");
  await act(async () => switchFor("Notifications on iPhone").click());
  expect(container.querySelector("[role=alert]")?.textContent).toBe("The database is busy.");
  expect(switchFor("Notifications on iPhone").getAttribute("aria-checked")).toBe("true");
});

it("sends a test and says how many iPhones got it", async () => {
  const fake = await mount({ available: true, companions: [PHONE], settings: SETTINGS });
  await act(async () => button("Send test")?.click());
  expect(fake.api.sendCompanionTest).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Sent to 1 iPhone.");
  fake.api.sendCompanionTest.mockResolvedValueOnce({ companions: 2, delivered: 1 });
  await act(async () => button("Send test")?.click());
  expect(container.textContent).toContain("Sent to 1 of 2 iPhones.");
});

it("shows the relay's last failure", async () => {
  await mount({ available: true, companions: [PHONE], settings: SETTINGS, lastError: "Bridge could not reach Bridge Cloud." });
  expect(container.querySelector("[role=alert]")?.textContent).toBe("Bridge could not reach Bridge Cloud.");
});

it("offers a retry when the list cannot be read", async () => {
  const fake = host({ available: true, companions: [], settings: SETTINGS });
  fake.api.listCompanions.mockRejectedValueOnce("Bridge could not reach Bridge Cloud.");
  await act(async () => { root.render(<IphonePage api={fake.api as unknown as IphoneApi} />); });
  await act(async () => { await Promise.resolve(); });
  expect(container.querySelector("[role=alert]")?.textContent).toBe("Bridge could not reach Bridge Cloud.");
  await act(async () => button("Retry")?.click());
  expect(container.textContent).toContain("No iPhone connected yet");
});
