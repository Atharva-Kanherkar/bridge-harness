// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { DeviceInfo } from "../protocol/generated/protocol";
import { DevicePane } from "./DevicePane";
import { DeviceToolsSetting } from "./settings/DeviceToolsSetting";
import { LookProvider } from "@/components/ui/look";

const device = (over: Partial<DeviceInfo> = {}): DeviceInfo => ({ device: "Pixel_8", name: "Pixel_8", kind: "emulator", running: false, needsApproval: false, osVersion: null, ...over });
const sockets: { url: string; closed: boolean; sent: string[]; onclose: (() => void) | null }[] = [];
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("EncodedVideoChunk", class {});
  vi.stubGlobal("VideoDecoder", class { state = "unconfigured"; close() { this.state = "closed"; } });
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1; closed = false; sent: string[] = []; onclose: (() => void) | null = null; onmessage = null; binaryType = "";
    constructor(public url: string) { sockets.push(this); }
    send(text: string) { this.sent.push(text); }
    close() { this.closed = true; }
  });
  HTMLElement.prototype.setPointerCapture = () => {};
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ drawImage: vi.fn() })) as never;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); sockets.length = 0; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const draw = (sessionId: string, visible = true) => act(async () => {
  root.render(<LookProvider look="chat"><DevicePane sessionId={sessionId} visible={visible} onAttachPicture={() => {}} /></LookProvider>);
});
const button = (name: string) => [...document.querySelectorAll("button")].find(item => item.getAttribute("aria-label") === name || item.textContent?.includes(name))!;
const click = (name: string) => act(async () => { button(name).click(); });

it("says what to install when the Android SDK is missing", async () => {
  vi.spyOn(bridgeApi, "listDevices").mockResolvedValue({ devices: [], sdkMissing: "Install Android Studio." });
  await draw("missing");
  expect(host.textContent).toContain("Android SDK not found");
  expect(host.textContent).toContain("Install Android Studio.");
});

it("lists devices by name, and a phone that still has to allow this Mac cannot be opened", async () => {
  vi.spyOn(bridgeApi, "listDevices").mockResolvedValue({ sdkMissing: null, devices: [device({ running: true, osVersion: "15" }), device({ device: "R5", name: "Galaxy S24", kind: "physical", needsApproval: true })] });
  await draw("list");
  expect(button("Pixel 8").textContent).toContain("Android 15 · Running");
  expect(button("Galaxy S24").textContent).toContain("Allow USB debugging on the phone");
  expect(button("Galaxy S24").disabled).toBe(true);
});

it("streams only while it is seen, and comes back to the same device", async () => {
  vi.spyOn(bridgeApi, "listDevices").mockResolvedValue({ sdkMissing: null, devices: [device()] });
  let links = 0;
  const open = vi.spyOn(bridgeApi, "openDevice").mockImplementation(async () => ({ device: "emulator-5554", streamUrl: `ws://127.0.0.1:1/${++links}` }));
  await draw("chat-a");
  await click("Pixel 8");
  await click("Home");
  expect(sockets[0].sent).toEqual([JSON.stringify({ type: "press", name: "home" })]);
  await draw("chat-a", false);
  expect(sockets[0].closed).toBe(true);
  await draw("chat-a", true);
  // A link works once, so every return asks for a new one.
  expect(sockets.map(socket => socket.url)).toEqual(["ws://127.0.0.1:1/1", "ws://127.0.0.1:1/2"]);
  act(() => root.render(null));
  await draw("chat-a");
  expect(open).toHaveBeenCalledTimes(3);
});

it("offers to reconnect a device that went away", async () => {
  vi.spyOn(bridgeApi, "listDevices").mockResolvedValue({ sdkMissing: null, devices: [device()] });
  const open = vi.spyOn(bridgeApi, "openDevice").mockResolvedValue({ device: "emulator-5554", streamUrl: "ws://127.0.0.1:1/a" });
  await draw("chat-b");
  await click("Pixel 8");
  act(() => sockets[0].onclose?.());
  expect(host.querySelector("[role=alert]")?.textContent).toContain("The device disconnected.");
  await click("Reconnect");
  expect(open).toHaveBeenCalledTimes(2);
  expect(host.querySelector("[role=alert]")).toBeNull();
});

it("shows a focus ring only when the keyboard brought focus to the screen", async () => {
  vi.spyOn(bridgeApi, "listDevices").mockResolvedValue({ sdkMissing: null, devices: [device()] });
  vi.spyOn(bridgeApi, "openDevice").mockResolvedValue({ device: "emulator-5554", streamUrl: "ws://127.0.0.1:1/a" });
  await draw("chat-e");
  await click("Pixel 8");
  const ring = () => host.querySelector("[data-slot=keyboard-focus]");
  act(() => host.querySelector("textarea")!.focus());
  expect(ring()).not.toBeNull();
  const screen = host.querySelector<HTMLElement>("[role=application]")!;
  screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 200 }) as DOMRect;
  act(() => { screen.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 })); });
  expect(document.activeElement).toBe(host.querySelector("textarea"));
  expect(ring()).toBeNull();
});

it("shuts down without calling it a lost device, and says when it stayed on", async () => {
  vi.spyOn(bridgeApi, "listDevices").mockResolvedValue({ sdkMissing: null, devices: [device({ running: true })] });
  const open = vi.spyOn(bridgeApi, "openDevice").mockResolvedValue({ device: "emulator-5554", streamUrl: "ws://127.0.0.1:1/a" });
  let fail: (reason: Error) => void = () => {};
  vi.spyOn(bridgeApi, "shutDownDevice").mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  await draw("chat-d");
  await click("Pixel 8");
  await click("More for Pixel 8");
  await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent === "Shut down")!.click(); });
  act(() => sockets[0].onclose?.());
  expect(host.querySelector("[role=status]")?.textContent).toBe("Shutting down Pixel 8.");
  expect(host.querySelector("[role=alert]")).toBeNull();
  // Hiding and showing the pane must not start it again.
  await draw("chat-d", false);
  await draw("chat-d", true);
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => { fail(new Error("The emulator did not shut down. Try again.")); });
  expect(host.querySelector("[role=alert]")?.textContent).toContain("did not shut down");
});

it("never offers to shut down a real phone", async () => {
  vi.spyOn(bridgeApi, "listDevices").mockResolvedValue({ sdkMissing: null, devices: [device({ device: "R5", name: "Galaxy S24", kind: "physical", running: true })] });
  vi.spyOn(bridgeApi, "openDevice").mockResolvedValue({ device: "R5", streamUrl: "ws://127.0.0.1:1/a" });
  await draw("chat-c");
  await click("Galaxy S24");
  await click("More for Galaxy S24");
  expect(document.body.textContent).toContain("Volume up");
  expect(document.body.textContent).not.toContain("Shut down");
});

it("keeps chats off devices until the person turns it on", async () => {
  vi.spyOn(bridgeApi, "getAppPreferences").mockResolvedValue({ revision: 0, values: {} });
  const save = vi.spyOn(bridgeApi, "saveAppPreferences").mockResolvedValue({ revision: 1, values: { allowDeviceTools: true } });
  await act(async () => { root.render(<DeviceToolsSetting />); });
  const toggle = host.querySelector<HTMLElement>("[role=switch]")!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => { toggle.click(); });
  expect(save).toHaveBeenCalledWith({ allowDeviceTools: true });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});
