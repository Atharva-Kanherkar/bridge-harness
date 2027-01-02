// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import type { BridgeCommandOverview } from "../../bridgeCommand";
import { BridgeCommandSetting } from "./BridgeCommandSetting";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement, root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const toggle = () => container.querySelector<HTMLElement>('[role="switch"]')!;
const repair = () => [...container.querySelectorAll("button")].find(node => node.textContent === "Repair");
const off: BridgeCommandOverview = { on: false, ask: false, unavailable: null, agents: [{ id: "claude", state: "missing" }, { id: "codex", state: "missing" }] };
const on: BridgeCommandOverview = { ...off, on: true, agents: [{ id: "claude", state: "installed" }, { id: "codex", state: "installed" }] };
const show = async (status: BridgeCommandOverview | null) => {
  vi.spyOn(bridgeApi, "bridgeCommandStatus").mockResolvedValue(status);
  act(() => root.render(<BridgeCommandSetting />)); await settle();
};

it("turns the command on and off, and lists the agents while it is on", async () => {
  const turn = vi.spyOn(bridgeApi, "turnBridgeCommand").mockImplementation(async next => (next ? on : off));
  await show(off);
  expect(container.textContent).not.toContain("Ready");
  act(() => toggle().click()); await settle();
  expect(turn).toHaveBeenLastCalledWith(true);
  expect(container.textContent).toContain("Type $bridge.");
  expect(repair()).toBeUndefined();
  act(() => toggle().click()); await settle();
  expect(turn).toHaveBeenLastCalledWith(false);
  expect(container.textContent).not.toContain("Ready");
});

it("offers a repair and shows why an agent has a problem", async () => {
  const turn = vi.spyOn(bridgeApi, "turnBridgeCommand").mockResolvedValue(on);
  await show({ ...on, agents: [{ id: "claude", state: "outdated" }, { id: "codex", state: "blocked", reason: "Bridge couldn't read hooks.json." }] });
  expect(container.textContent).toContain("Bridge couldn't read hooks.json.");
  act(() => repair()!.click()); await settle();
  expect(turn).toHaveBeenCalledWith(true);
  expect(repair()).toBeUndefined();
});

it("keeps showing what could not be removed", async () => {
  await show({ ...off, agents: [{ id: "claude", state: "missing" }, { id: "codex", state: "blocked", reason: "Bridge couldn't read hooks.json." }] });
  expect(container.textContent).toContain("Bridge couldn't read hooks.json.");
  expect(container.textContent).not.toContain("missing or old");
});

it("can be turned off, but not on, from a place the app will not stay", async () => {
  const unavailable = "Move Bridge to your Applications folder first, then open it from there.";
  await show({ ...off, unavailable });
  expect(container.textContent).toContain(unavailable);
  expect(toggle().matches("[data-disabled], [disabled], [aria-disabled=true]")).toBe(true);
  act(() => root.unmount()); root = createRoot(container);
  await show({ ...on, unavailable, agents: [{ id: "claude", state: "outdated" }] });
  expect(container.textContent).toContain("Not checked");
  expect(container.textContent).not.toContain("missing or old");
  expect(repair()).toBeUndefined();
  expect(toggle().matches("[data-disabled], [disabled], [aria-disabled=true]")).toBe(false);
});

it("is absent in a browser and says so when it cannot be read", async () => {
  await show(null);
  expect(container.textContent).toBe("");
  act(() => root.unmount()); root = createRoot(container);
  vi.spyOn(bridgeApi, "bridgeCommandStatus").mockRejectedValue(new Error("no"));
  act(() => root.render(<BridgeCommandSetting />)); await settle();
  expect(container.querySelector('[role="alert"]')).toBeTruthy();
});
