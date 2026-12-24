// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MachineMenu } from "./MachineMenu";
import { LookProvider } from "@/components/ui/look";
import { THIS_COMPUTER, addMachine, cancelConnecting, connectMachine, forgetMachine, readMachines, showThisComputer, type MachinesState } from "../machines";

vi.mock("../machines", async original => ({
  ...await original<typeof import("../machines")>(),
  readMachines: vi.fn(), addMachine: vi.fn(), connectMachine: vi.fn(), cancelConnecting: vi.fn(), forgetMachine: vi.fn(), showThisComputer: vi.fn(),
  onMachineProgress: vi.fn(async (handler: (text: string) => void) => { progress = handler; return () => undefined; }),
}));

const box = { id: "m1", name: "devbox", address: "me@devbox" };
const here: MachinesState = { machines: [box], active: null, updateAvailable: false };
let progress: (text: string) => void;
let container: HTMLDivElement;
let root: Root;

async function mount(state: MachinesState | null) {
  vi.mocked(readMachines).mockResolvedValue(state);
  await act(async () => root.render(<LookProvider look="chat"><MachineMenu /></LookProvider>));
}
const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
const click = (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const open = () => click(container.querySelector('[aria-haspopup="menu"]')!);
async function type(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = () => act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("MachineMenu", () => {
  it("is absent where the window cannot change machines", async () => {
    await mount(null);
    expect(container.textContent).toBe("");
  });

  it("adds a machine, shows its progress and cancels", async () => {
    await mount({ ...here, machines: [] });
    vi.mocked(addMachine).mockResolvedValue(box);
    vi.mocked(connectMachine).mockReturnValue(new Promise(() => undefined));
    await open();
    await click(button("Add a machine"));
    await type("machine-address", "me@devbox");
    await submit();
    expect(addMachine).toHaveBeenCalledWith("me@devbox", "");
    expect(connectMachine).toHaveBeenCalledWith(box, false);
    await act(async () => progress("Installing the Bridge server"));
    expect(document.body.textContent).toContain("Installing the Bridge server");
    await click(button("Cancel"));
    expect(cancelConnecting).toHaveBeenCalled();
  });

  it("keeps a wrong address in the form with the reason", async () => {
    await mount(here);
    vi.mocked(addMachine).mockRejectedValue("Type an address like user@host.");
    await open();
    await click(button("Add a machine"));
    await type("machine-address", "-bad");
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Type an address like user@host.");
    expect((document.getElementById("machine-address") as HTMLInputElement).value).toBe("-bad");
  });

  it("says why connecting failed, and asks before an update stops work", async () => {
    await mount(here);
    vi.mocked(connectMachine).mockRejectedValueOnce({ message: "It runs an older server.", needsUpdate: true });
    await open();
    await click(button("devbox"));
    expect(document.body.textContent).toContain("It runs an older server.");
    await click(button("Update its server"));
    expect(document.body.textContent).toContain("Agents working there now will stop.");
    expect(connectMachine).toHaveBeenCalledTimes(1);
    vi.mocked(connectMachine).mockReturnValue(new Promise(() => undefined));
    await click(button("Stop work and update"));
    expect(connectMachine).toHaveBeenLastCalledWith(box, true);
  });

  it("goes back to this computer and forgets a machine", async () => {
    await mount({ ...here, active: "m1" });
    expect(container.textContent).toContain("devbox");
    await open();
    await click(button(THIS_COMPUTER));
    expect(showThisComputer).toHaveBeenCalled();
    vi.mocked(forgetMachine).mockResolvedValue({ ...here, machines: [] });
    await open();
    await click(button("Forget devbox"));
    expect(forgetMachine).toHaveBeenCalledWith("m1");
  });
});
