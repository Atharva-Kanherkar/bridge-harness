// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Set<(event: { payload: unknown }) => void>(),
  order: [] as string[],
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: shell.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, handler: (event: { payload: unknown }) => void) => {
    shell.order.push("listen");
    shell.listeners.add(handler);
    return () => shell.listeners.delete(handler);
  },
}));

import { connectMachine, readMachines, shownMachine } from "./machines";

const box = { id: "m1", name: "devbox", address: "me@devbox" };
const reload = vi.fn();

beforeEach(() => {
  (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  vi.stubGlobal("location", { reload });
  sessionStorage.clear();
  shell.order.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the machine in the window", () => {
  it("is this computer when what was saved is damaged", () => {
    for (const saved of ["{", "3", "null", "[]", '{"id":"m1"}', '{"id":1,"name":"a","address":"b"}']) {
      sessionStorage.setItem("bridge.machine", saved);
      expect(shownMachine(), saved).toBeNull();
    }
    sessionStorage.setItem("bridge.machine", JSON.stringify(box));
    expect(shownMachine()).toEqual(box);
  });

  it("follows the shell once, and never reloads over a machine that is not in the list", async () => {
    shell.invoke.mockResolvedValue({ machines: [box], active: "m1" });
    await readMachines();
    expect(reload).toHaveBeenCalledTimes(1);
    await readMachines();
    expect(reload).toHaveBeenCalledTimes(1);

    sessionStorage.clear();
    shell.invoke.mockResolvedValue({ machines: [], active: "gone" });
    await readMachines();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("connecting", () => {
  it("hears its own progress from the start, and is the only one it cancels", async () => {
    let finish = () => {};
    shell.invoke.mockImplementation((command: string) => {
      shell.order.push(command);
      return command === "machines_connect" ? new Promise<void>(resolve => { finish = resolve; }) : Promise.resolve();
    });
    const said: string[] = [];
    const connecting = connectMachine(box, false, text => said.push(text));
    await vi.waitFor(() => expect(shell.order).toEqual(["listen", "machines_connect"]));
    const { attempt } = shell.invoke.mock.calls[0][1] as { attempt: string };
    for (const listener of shell.listeners) {
      listener({ payload: { attempt: "another", text: "Not mine" } });
      listener({ payload: { attempt, text: "Installing" } });
    }
    expect(said).toEqual(["Installing"]);
    connecting.cancel();
    expect(shell.invoke).toHaveBeenLastCalledWith("machines_cancel", { attempt });

    finish();
    await connecting.done;
    expect(shell.listeners.size).toBe(0);
    expect(shownMachine()).toEqual(box);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("stays where it is when connecting fails", async () => {
    shell.invoke.mockRejectedValue("No route to host");
    await expect(connectMachine(box, false, () => {}).done).rejects.toBe("No route to host");
    expect(shell.listeners.size).toBe(0);
    expect(shownMachine()).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });
});
