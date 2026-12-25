import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const open = vi.hoisted(() => vi.fn());
const mode = vi.hoisted(() => ({ value: "tauri" }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));
vi.mock("./api", () => ({ backendMode: () => mode.value }));

import { canPickFiles, onPathRequest, pickFiles, pickPath } from "./pathPicker";

describe("pickFiles", () => {
  beforeEach(() => { open.mockReset(); mode.value = "tauri"; });

  it("takes several files of any type from the native dialog", async () => {
    open.mockResolvedValue(["/a/data.json", "/a/notes.md"]);
    expect(await pickFiles("Attach files", "/demo.json")).toEqual(["/a/data.json", "/a/notes.md"]);
    expect(open).toHaveBeenCalledWith({ title: "Attach files", multiple: true });
  });

  it("returns nothing when the dialog is cancelled", async () => {
    open.mockResolvedValue(null);
    expect(await pickFiles("Attach files", "/demo.json")).toEqual([]);
  });

  it("is not offered in a browser tab, whose dialog shows another disk", () => {
    expect(canPickFiles()).toBe(true);
    mode.value = "web";
    expect(canPickFiles()).toBe(false);
  });
});

describe("pickPath on another machine", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    mode.value = "tauri";
    vi.stubGlobal("sessionStorage", { getItem: (key: string) => store.get(key) ?? null });
    store.set("bridge.machine", JSON.stringify({ id: "m1", name: "devbox", address: "me@devbox" }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("offers cloning only to a caller that can clone", async () => {
    const hints: string[] = [];
    const stop = onPathRequest(request => { hints.push(request.hint); request.answer("/srv/app"); });
    expect(await pickPath({ directory: true, title: "Choose a project folder", cloneable: true }, "")).toBe("/srv/app");
    await pickPath({ directory: true, title: "Connect a folder" }, "");
    await pickPath({ title: "Choose a file" }, "");
    stop();
    expect(hints).toEqual([
      "The full folder path on devbox, or a GitHub repository to clone there.",
      "The full folder path on devbox.",
      "The full path on devbox.",
    ]);
  });
});
