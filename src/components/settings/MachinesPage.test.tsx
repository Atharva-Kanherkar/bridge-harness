// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MachinesPage } from "./MachinesPage";
import { THIS_COMPUTER, connectMachine, forgetMachine, readMachines, showThisComputer, type MachinesState } from "../../machines";

vi.mock("../../machines", async original => ({
  ...await original<typeof import("../../machines")>(),
  readMachines: vi.fn(), connectMachine: vi.fn(), forgetMachine: vi.fn(), showThisComputer: vi.fn(),
}));

const box = { id: "m1", name: "devbox", address: "me@devbox" };
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(connectMachine).mockReturnValue({ done: new Promise(() => {}), cancel: vi.fn() });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function mount(state: MachinesState | null) {
  vi.mocked(readMachines).mockResolvedValue(state);
  await act(async () => root.render(<MachinesPage />));
}
const named = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const item = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(row => row.textContent === label);
const click = (element: HTMLElement | null | undefined) => act(async () => element!.click());

it("lists the machines and connects to the one chosen", async () => {
  await mount({ machines: [box], active: null });
  expect(container.textContent).toContain("me@devbox");
  expect(named(`Use ${THIS_COMPUTER}`)).toBeNull();
  await click(named("Use devbox"));
  expect(connectMachine).toHaveBeenCalledWith(box, false, expect.any(Function));
  expect(document.body.textContent).toContain("Connecting to devbox");
});

it("offers to reinstall only the machine in use, and goes back to this computer", async () => {
  const other = { id: "m2", name: "gpu", address: "me@gpu" };
  await mount({ machines: [box, other], active: "m1" });
  await click(named("More for gpu"));
  expect(item("Reinstall its server")).toBeUndefined();
  await click(named("More for gpu"));
  await click(named("More for devbox"));
  expect(item("Reinstall its server")).toBeDefined();
  await click(named(`Use ${THIS_COMPUTER}`));
  expect(showThisComputer).toHaveBeenCalledOnce();
});

it("forgets a machine", async () => {
  await mount({ machines: [box], active: null });
  vi.mocked(forgetMachine).mockResolvedValue({ machines: [], active: null });
  await click(named("More for devbox"));
  await click(item("Forget devbox"));
  expect(forgetMachine).toHaveBeenCalledWith("m1");
  expect(container.textContent).not.toContain("devbox");
});

it("names no machine where the window cannot change machines", async () => {
  await mount(null);
  expect(container.textContent).toContain("Machines cannot be changed here");
  expect(container.textContent).not.toContain(THIS_COMPUTER);
  expect(container.textContent).not.toContain("In use");
  expect(container.textContent).not.toContain("Add a machine");
});
