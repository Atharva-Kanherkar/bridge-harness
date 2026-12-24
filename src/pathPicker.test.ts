import { beforeEach, describe, expect, it, vi } from "vitest";

const open = vi.hoisted(() => vi.fn());
const mode = vi.hoisted(() => ({ value: "tauri" }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));
vi.mock("./api", () => ({ backendMode: () => mode.value }));

import { canPickFiles, pickFiles } from "./pathPicker";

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
