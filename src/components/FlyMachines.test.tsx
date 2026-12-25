// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FlyMachines } from "./FlyMachines";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { createFlyMachine, deleteFlyMachine, flyAccount, flySignIn, flySignOut, flyStates, stopFlyMachine, type Machine } from "../machines";

vi.mock("../machines", async original => ({
  ...await original<typeof import("../machines")>(),
  flyAccount: vi.fn(), flySignIn: vi.fn(), flySignOut: vi.fn(), flyStates: vi.fn(), createFlyMachine: vi.fn(), stopFlyMachine: vi.fn(), deleteFlyMachine: vi.fn(),
}));

const tokyo: Machine = { id: "m1", name: "Tokyo box", address: "bridge@bridge-a.fly.dev", fly: { region: "nrt", size: "medium" } };
const on = { onOpen: vi.fn(), onMade: vi.fn(), onDeleted: vi.fn(), onFailed: vi.fn(), onClose: vi.fn() };
let container: HTMLDivElement;
let root: Root;

const mount = (machines: Machine[]) => act(async () => root.render(<Dialog open><DialogContent><FlyMachines machines={machines} {...on} /></DialogContent></Dialog>));
const text = () => document.querySelector('[role="dialog"]')!.textContent!;
const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
const click = (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const submit = () => act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(flyAccount).mockResolvedValue("acme");
  vi.mocked(flyStates).mockResolvedValue([{ id: "m1", state: "started", problem: null }]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("FlyMachines", () => {
  it("signs in with a token, and says why one is refused", async () => {
    vi.mocked(flyAccount).mockResolvedValue(null);
    vi.mocked(flySignIn).mockRejectedValueOnce("Fly.io did not accept the token.").mockResolvedValue("acme");
    await mount([]);
    const input = document.getElementById("fly-token") as HTMLInputElement;
    expect(input.type).toBe("password");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "FlyV1 a");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Fly.io did not accept the token.");
    await submit();
    expect(flySignIn).toHaveBeenLastCalledWith("FlyV1 a");
    expect(text()).toContain("New Fly.io machine");
  });

  it("signs out with and without machines", async () => {
    for (const machines of [[], [tokyo]]) {
      vi.mocked(flySignOut).mockClear();
      await mount(machines);
      await click(button("Sign out"));
      expect(flySignOut).toHaveBeenCalled();
      expect(text()).toContain("Sign in to Fly.io");
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it("makes a machine, shows its progress and hands it over", async () => {
    let finish!: (machine: Machine) => void;
    let progress!: (text: string) => void;
    vi.mocked(createFlyMachine).mockImplementation((_wish, say) => {
      progress = say;
      return { done: new Promise(done => { finish = done; }), cancel: vi.fn() };
    });
    await mount([]);
    expect(text()).toContain("until you turn it off or delete it");
    await submit();
    expect(createFlyMachine).toHaveBeenCalledWith({ name: expect.stringMatching(/^Fly\.io /), region: expect.any(String), size: "medium" }, expect.any(Function));
    await act(async () => progress("Starting it for the first time"));
    expect(text()).toContain("Starting it for the first time");
    await act(async () => finish(tokyo));
    expect(on.onMade).toHaveBeenCalledWith(tokyo);
  });

  it("cancels a machine nobody waits for, and goes back to the form when making fails", async () => {
    let fail!: (reason: string) => void;
    const cancel = vi.fn();
    vi.mocked(createFlyMachine).mockImplementation(() => ({ done: new Promise((_, no) => { fail = no; }), cancel }));
    await mount([]);
    await submit();
    await click(button("Cancel"));
    expect(cancel).toHaveBeenCalled();
    expect(text()).toContain("Cancelling");
    await act(async () => fail("Fly.io said: no room."));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Fly.io said: no room.");
    expect(on.onFailed).toHaveBeenCalled();
    await submit();
    cancel.mockClear();
    act(() => root.unmount());
    expect(cancel).toHaveBeenCalled();
    root = createRoot(container);
  });

  it("lists each machine and asks before it turns one off", async () => {
    await mount([tokyo]);
    expect(text()).toContain("On · Tokyo · 4 CPUs, 8 GB memory");
    await click(button("Turn off"));
    expect(text()).toContain("Agents working there will stop.");
    expect(stopFlyMachine).not.toHaveBeenCalled();
    vi.mocked(flyStates).mockResolvedValue([{ id: "m1", state: "stopped", problem: null }]);
    await click(button("Turn off"));
    expect(stopFlyMachine).toHaveBeenCalledWith("m1");
    expect(text()).toContain("Off · Tokyo");
    expect(button("Turn off")).toBeUndefined();
    await click(button("Open"));
    expect(on.onOpen).toHaveBeenCalledWith(tokyo);
  });

  it("asks before it deletes, and keeps the machine when that fails", async () => {
    vi.mocked(deleteFlyMachine).mockRejectedValueOnce("Bridge could not reach Fly.io.").mockResolvedValue({ machines: [], active: null });
    await mount([tokyo]);
    await click(button("Delete"));
    expect(text()).toContain("erases its projects, chats and sign-ins");
    expect(deleteFlyMachine).not.toHaveBeenCalled();
    await click(button("Delete machine"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Bridge could not reach Fly.io.");
    expect(on.onDeleted).not.toHaveBeenCalled();
    await click(button("Delete machine"));
    expect(on.onDeleted).toHaveBeenCalledWith({ machines: [], active: null });
  });

  it("says why it cannot look at a machine", async () => {
    vi.mocked(flyStates).mockResolvedValue([{ id: "m1", state: null, problem: "This machine is in the Fly.io organization other." }]);
    await mount([tokyo]);
    expect(text()).toContain("Unknown · Tokyo");
    expect(text()).toContain("organization other");
  });
});
