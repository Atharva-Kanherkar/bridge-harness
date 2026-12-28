// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const typed = vi.hoisted(() => ({ path: "" }));
vi.mock("./pathPicker", async original => ({ ...await original<typeof import("./pathPicker")>(), pickPath: async () => typed.path }));
vi.mock("./machines", async original => {
  const box = { id: "m1", name: "devbox", address: "me@devbox" };
  return {
    ...await original<typeof import("./machines")>(),
    shownMachine: () => box,
    readMachines: async () => ({ machines: [box], active: "m1" }),
  };
});

import { App } from "./App";
import { bridgeApi } from "./api";

let container: HTMLDivElement;
let root: Root;

async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.includes(text))!;
const machineMenu = () => container.querySelector('[aria-label="Working on devbox. Change machine"]');

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

async function start() {
  await act(async () => root.render(<App />));
  await settle();
  const recommended = button("Use recommended defaults");
  if (recommended) {
    await act(async () => recommended.click());
    await settle();
  }
}
async function addProject(path: string) {
  typed.path = path;
  await act(async () => container.querySelector<HTMLButtonElement>('nav[aria-label="Main navigation"] button[aria-label^="Apps"]')!.click());
  await act(async () => document.body.querySelector<HTMLElement>('[role="option"][aria-label^="Projects"]')!.click());
  await settle();
  await act(async () => button("New project").click());
  await settle();
  await act(async () => button("Choose a folder").click());
  await settle();
}

describe("a machine that does not answer", () => {
  it("can be left while Bridge loads and when it could not start", async () => {
    let fail: (error: Error) => void = () => {};
    vi.spyOn(bridgeApi, "health").mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    await act(async () => root.render(<App />));
    await settle();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(machineMenu()).not.toBeNull();
    await act(async () => fail(new Error("The Bridge daemon is not reachable")));
    await vi.waitFor(async () => {
      await settle();
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });
    expect(machineMenu()).not.toBeNull();
  });
});

describe("adding a project on another machine", () => {
  it("leaves no project behind for a folder that is not there", async () => {
    await start();
    const before = (await bridgeApi.state()).workspaces.map(item => item.id);
    vi.spyOn(bridgeApi, "connectWorkspaceFolder").mockRejectedValue(new Error("There is no folder at /home/dev/nope."));
    await addProject("/home/dev/nope");
    expect(document.body.textContent).toContain("There is no folder at nope.");
    expect((await bridgeApi.state()).workspaces.map(item => item.id)).toEqual(before);
  });

  it("refuses a repository it cannot clone before it makes anything", async () => {
    await start();
    const create = vi.spyOn(bridgeApi, "createWorkspace");
    const clone = vi.spyOn(bridgeApi, "cloneWorkspaceRepo");
    await addProject("https://gitlab.com/team/app.git");
    expect(document.body.textContent).toContain("Bridge can clone from GitHub only.");
    expect(create).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
  });

  it("finds the project already on a folder typed with ~", async () => {
    const health = await bridgeApi.health();
    vi.spyOn(bridgeApi, "health").mockResolvedValue({ ...health, database: "/home/dev/.bridge-server/data/bridge.db" });
    await start();
    const create = vi.spyOn(bridgeApi, "createWorkspace");
    await addProject("~/app/");
    await addProject("/home/dev/app");
    expect(create).toHaveBeenCalledTimes(1);
    expect((await bridgeApi.state()).workspaces.filter(item => item.path === "/home/dev/app")).toHaveLength(1);
  });
});
