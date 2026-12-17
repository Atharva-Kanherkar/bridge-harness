// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PhoneDevice, PhoneLinkSettings, PhoneLinkStatus, PhoneOffer } from "../../protocol/generated/protocol";
import { PHONE_BIND_POLL_MS, PHONE_BIND_WAIT_MS, PHONE_PAIRING_POLL_MS, PhoneLinkGroup, type PhoneLinkApi } from "./PhoneLinkGroup";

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

const PHONE: PhoneDevice = {
  deviceId: "ph_1",
  name: "Ada's iPhone",
  pairedAt: new Date(Date.now() - 86_400_000).toISOString(),
  connected: true,
};
const OFFER: PhoneOffer = {
  link: "bridge-companion://pair?code=secret",
  qr: ["1110", "1010", "1110", "0001"],
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  deviceId: "ph_2",
};

function status(settings: PhoneLinkSettings, devices: PhoneDevice[] = []): PhoneLinkStatus {
  return settings.enabled
    ? { settings, listening: true, port: 4319, endpoints: ["ws://192.168.1.24:4319"], devices }
    : { settings, listening: false, endpoints: [], devices };
}

function host(initial: PhoneLinkStatus) {
  let current = initial;
  const api = {
    phoneLinkStatus: vi.fn(async () => current),
    savePhoneLinkSettings: vi.fn(async (settings: PhoneLinkSettings) => (current = status(settings, current.devices))),
    createPhoneOffer: vi.fn(async () => OFFER),
    cancelPhoneOffer: vi.fn(async (_deviceId: string) => current),
    renamePhoneDevice: vi.fn(async (deviceId: string, name: string) => {
      current = { ...current, devices: current.devices.map(device => (device.deviceId === deviceId ? { ...device, name } : device)) };
      return current;
    }),
    revokePhoneDevice: vi.fn(async (deviceId: string) => {
      current = { ...current, devices: current.devices.filter(device => device.deviceId !== deviceId) };
      return current;
    }),
    resetPhoneLink: vi.fn(async () => (current = { ...current, devices: [] })),
  };
  return { api, set: (next: PhoneLinkStatus) => { current = next; } };
}

async function mount(initial: PhoneLinkStatus) {
  const fake = host(initial);
  await act(async () => {
    root.render(<PhoneLinkGroup api={fake.api as unknown as PhoneLinkApi} />);
  });
  return fake;
}

/** The last match: a dialog's confirm button comes after the row button it answers. */
function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].filter(element => element.textContent === label || element.getAttribute("aria-label") === label).at(-1);
  if (!found) throw new Error(`no button ${label}`);
  return found as HTMLButtonElement;
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

it("is off by default and turning it on shows where it listens and lets a phone pair", async () => {
  const fake = await mount(status({ enabled: false, port: 4319 }));
  expect(container.textContent).toContain("Control from your iPhone");
  expect(container.textContent).not.toContain("Pair iPhone");
  await click(container.querySelector('[role="switch"]')!);
  expect(fake.api.savePhoneLinkSettings).toHaveBeenCalledWith({ enabled: true, port: 4319 });
  expect(container.textContent).toContain("Listening at 192.168.1.24:4319.");
  expect(button("Pair iPhone")).toBeTruthy();
});

it("reads again quickly after turning on, so Pair appears once the listener binds rather than 15 s later", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const fake = await mount(status({ enabled: false, port: 4319 }));
  // bridged answers the save before its listener has bound.
  fake.api.savePhoneLinkSettings.mockImplementationOnce(async (settings: PhoneLinkSettings) => {
    fake.set(status(settings));
    return { settings, listening: false, endpoints: [], devices: [] };
  });
  await click(container.querySelector('[role="switch"]')!);
  expect(container.querySelector('[role="status"][aria-label="Waiting for the listener"]')).not.toBeNull();
  expect(container.textContent).not.toContain("Not listening yet.");
  expect(container.textContent).not.toContain("Pair iPhone");
  await act(async () => {
    vi.advanceTimersByTime(PHONE_BIND_POLL_MS);
  });
  expect(button("Pair iPhone")).toBeTruthy();
  expect(container.textContent).toContain("Listening at 192.168.1.24:4319.");
});

it("stops reading quickly when the listener never binds", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const off = status({ enabled: false, port: 4319 });
  const fake = await mount(off);
  const stuck: PhoneLinkStatus = { settings: { enabled: true, port: 4319 }, listening: false, endpoints: [], devices: [] };
  fake.api.savePhoneLinkSettings.mockImplementationOnce(async () => {
    fake.set(stuck);
    return stuck;
  });
  await click(container.querySelector('[role="switch"]')!);
  await act(async () => {
    vi.advanceTimersByTime(PHONE_BIND_WAIT_MS * 2);
  });
  const reads = fake.api.phoneLinkStatus.mock.calls.length;
  expect(reads).toBeLessThanOrEqual(1 + PHONE_BIND_WAIT_MS / PHONE_BIND_POLL_MS);
  expect(container.textContent).toContain("Not listening yet.");
});

it("shows the code until the phone it was made for pairs, and never shows the link as text", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const fake = await mount(status({ enabled: true, port: 4319 }, [PHONE]));
  await click(button("Pair iPhone"));
  expect(container.querySelector('svg[role="img"]')).not.toBeNull();
  expect(container.textContent).not.toContain(OFFER.link);
  expect(container.textContent).toContain("Works once.");

  fake.set(status({ enabled: true, port: 4319 }, [{ ...PHONE, deviceId: "ph_2", name: "Work phone" }, PHONE]));
  await act(async () => {
    vi.advanceTimersByTime(PHONE_PAIRING_POLL_MS);
  });
  expect(container.querySelector('svg[role="img"]')).toBeNull();
  expect(container.textContent).toContain("Work phone is paired.");
});

it("cancel withdraws the code on the Mac, and so does leaving the page with one on screen", async () => {
  const fake = await mount(status({ enabled: true, port: 4319 }));
  await click(button("Pair iPhone"));
  await click(button("Cancel"));
  expect(fake.api.cancelPhoneOffer).toHaveBeenCalledWith(OFFER.deviceId);
  expect(container.querySelector('svg[role="img"]')).toBeNull();

  await click(button("Pair iPhone"));
  act(() => root.unmount());
  root = createRoot(container);
  expect(fake.api.cancelPhoneOffer).toHaveBeenCalledTimes(2);
});

it("leaving the page with no code on screen withdraws nothing", async () => {
  const fake = await mount(status({ enabled: true, port: 4319 }));
  act(() => root.unmount());
  root = createRoot(container);
  expect(fake.api.cancelPhoneOffer).not.toHaveBeenCalled();
});

it("removing a phone asks first", async () => {
  const fake = await mount(status({ enabled: true, port: 4319 }, [PHONE]));
  expect(container.textContent).toContain("Connected");
  await click(button(`Remove ${PHONE.name}`));
  expect(fake.api.revokePhoneDevice).not.toHaveBeenCalled();
  await click(button("Remove"));
  expect(fake.api.revokePhoneDevice).toHaveBeenCalledWith("ph_1");
  expect(container.textContent).toContain("can no longer reach this Mac");
});

it("reset asks first and forgets every phone", async () => {
  const fake = await mount(status({ enabled: true, port: 4319 }, [PHONE]));
  await click(button("Reset"));
  expect(fake.api.resetPhoneLink).not.toHaveBeenCalled();
  await click(button("Reset"));
  expect(fake.api.resetPhoneLink).toHaveBeenCalled();
  expect(container.textContent).toContain("No phone paired yet");
});

it("a listener that could not start says why", async () => {
  await mount({ settings: { enabled: true, port: 4319 }, listening: false, endpoints: [], devices: [], lastError: "Bridge could not listen for phones on port 4319: busy" });
  expect(container.querySelector(".text-destructive")?.textContent).toContain("could not listen for phones on port 4319");
});

it("copies the link for pasting on the iPhone without showing it", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await mount(status({ enabled: true, port: 4319 }));
  await click(button("Pair iPhone"));
  await click(button("Copy link"));
  expect(writeText).toHaveBeenCalledWith(OFFER.link);
  expect(container.textContent).toContain("Link copied.");
  expect(container.textContent).not.toContain(OFFER.link);
});
