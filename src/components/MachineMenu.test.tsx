// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MachineMenu } from "./MachineMenu";
import { LookProvider } from "@/components/ui/look";
import { THIS_COMPUTER, addMachine, connectMachine, forgetMachine, readMachines, readSshHosts, showThisComputer, type MachinesState } from "../machines";

vi.mock("../machines", async original => ({
  ...await original<typeof import("../machines")>(),
  readMachines: vi.fn(), readSshHosts: vi.fn(), addMachine: vi.fn(), connectMachine: vi.fn(), forgetMachine: vi.fn(), showThisComputer: vi.fn(),
  flyAccount: async () => null,
}));

const box = { id: "m1", name: "devbox", address: "me@devbox" };
const here: MachinesState = { machines: [box], active: null };
/** One entry per call: its progress, its end and its cancel. */
let attempts: { progress: (text: string) => void; fail: (error: unknown) => void; cancel: () => void }[];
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
  attempts = [];
  vi.mocked(readSshHosts).mockResolvedValue([]);
  vi.mocked(connectMachine).mockImplementation((_machine, _replace, progress) => {
    const cancel = vi.fn();
    const done = new Promise<void>((_, fail) => attempts.push({ progress, fail, cancel }));
    return { done, cancel };
  });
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
    await open();
    await click(button("Add a machine"));
    await type("machine-address", "me@devbox");
    await submit();
    expect(addMachine).toHaveBeenCalledWith("me@devbox", "");
    expect(connectMachine).toHaveBeenCalledWith(box, false, expect.any(Function));
    await act(async () => attempts[0].progress("Installing the Bridge server"));
    expect(document.body.textContent).toContain("Installing the Bridge server");
    await click(button("Cancel"));
    expect(attempts[0].cancel).toHaveBeenCalled();
    await act(async () => attempts[0].fail("Connecting was stopped."));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("offers the hosts of the SSH config, filters them and fills in the picked one", async () => {
    await mount(here);
    vi.mocked(readSshHosts).mockResolvedValue([{ name: "fly", hostName: "app.fly.dev" }, { name: "gpu", hostName: null }]);
    vi.mocked(addMachine).mockResolvedValue({ ...box, address: "fly" });
    const names = () => [...document.querySelectorAll('[aria-labelledby="ssh-hosts"] button')].map(item => item.textContent);
    await open();
    await click(button("Add a machine"));
    expect(names()).toEqual(["flyapp.fly.dev", "gpu"]);
    await type("machine-address", "FLY.dev");
    expect(names()).toEqual(["flyapp.fly.dev"]);
    await click(button("flyapp.fly.dev"));
    expect((document.getElementById("machine-address") as HTMLInputElement).value).toBe("fly");
    expect(names()).toEqual(["flyapp.fly.dev", "gpu"]);
    expect(connectMachine).not.toHaveBeenCalled();
    await submit();
    expect(addMachine).toHaveBeenCalledWith("fly", "");
  });

  it("still takes a typed address when the SSH config cannot be read", async () => {
    await mount(here);
    vi.mocked(readSshHosts).mockRejectedValue("Bridge could not find your home folder.");
    vi.mocked(addMachine).mockResolvedValue(box);
    await open();
    await click(button("Add a machine"));
    expect(document.body.textContent).toContain("Could not read your SSH config: Bridge could not find your home folder.");
    await type("machine-address", "me@devbox");
    await submit();
    expect(addMachine).toHaveBeenCalledWith("me@devbox", "");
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
    await open();
    await click(button("devbox"));
    await act(async () => attempts[0].fail({ message: "It runs an older server.", needsUpdate: true }));
    expect(document.body.textContent).toContain("It runs an older server.");
    await click(button("Update its server"));
    expect(document.body.textContent).toContain("Agents working there now will stop.");
    expect(connectMachine).toHaveBeenCalledTimes(1);
    await click(button("Stop work and replace"));
    expect(connectMachine).toHaveBeenLastCalledWith(box, true, expect.any(Function));
  });

  it("does not let an older attempt speak in the dialog of the next one", async () => {
    await mount({ ...here, machines: [box, { id: "m2", name: "other", address: "me@other" }] });
    await open();
    await click(button("devbox"));
    await click(button("Cancel"));
    await open();
    await click(button("other"));
    await act(async () => { attempts[0].progress("Installing on devbox"); attempts[0].fail("Connecting was stopped."); });
    expect(document.body.textContent).toContain("Connecting to other");
    expect(document.body.textContent).not.toContain("Connecting was stopped.");
    expect(document.body.textContent).not.toContain("Installing on devbox");
  });

  it("installs the server of the machine in the window again", async () => {
    await mount({ ...here, active: "m1" });
    await open();
    await click(button("Reinstall its server"));
    expect(connectMachine).not.toHaveBeenCalled();
    await click(button("Stop work and replace"));
    expect(connectMachine).toHaveBeenCalledWith(box, true, expect.any(Function));
  });

  it("says when a machine could not be forgotten or left", async () => {
    await mount({ ...here, active: "m1" });
    vi.mocked(forgetMachine).mockRejectedValue("The list could not be saved.");
    await open();
    await click(button("Forget devbox"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("The list could not be saved.");
    await click(button("Close"));
    vi.mocked(showThisComputer).mockRejectedValue("Bridge is quitting.");
    await open();
    await click(button(THIS_COMPUTER));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Bridge is quitting.");
  });

  it("does not offer to forget a Fly.io machine, which would go on costing money", async () => {
    const fly = { ...box, fly: { region: "nrt", size: "small" as const } };
    await mount({ machines: [fly], active: "m1" });
    await open();
    expect(button("Forget devbox")).toBeUndefined();
  });

  it("leads from a Fly.io machine that cannot be reached to the list where it can be deleted", async () => {
    await mount({ machines: [{ ...box, fly: { region: "nrt", size: "small" } }], active: null });
    await open();
    await click(button("devbox"));
    await act(async () => attempts[0].fail("Fly.io no longer has this machine."));
    expect(button("Forget machine")).toBeUndefined();
    expect(button("Fly.io machines")).toBeDefined();
  });

  it("stops a connection whose dialog is gone", async () => {
    await mount(here);
    await open();
    await click(button("devbox"));
    act(() => root.unmount());
    expect(attempts[0].cancel).toHaveBeenCalled();
    root = createRoot(container);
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
