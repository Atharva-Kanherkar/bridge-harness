// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAIN_FOLDER_POLL_MS, plainFolderId, usePlainFolderWatch } from "./usePlainFolderWatch";

let root: Root;
const refresh = vi.fn(async (_id: string) => {});
function Watch({ id }: { id?: string }) {
  usePlainFolderWatch(id, refresh);
  return null;
}
const render = (id?: string) => act(async () => { root.render(<Watch id={id} />); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  refresh.mockClear();
  root = createRoot(document.createElement("div"));
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

describe("plainFolderId", () => {
  it("names only a folder that has a path and no project", () => {
    expect(plainFolderId({ id: "w", path: "/notes", projectId: null })).toBe("w");
    expect(plainFolderId({ id: "w", path: "/notes", projectId: "p" })).toBeUndefined();
    expect(plainFolderId({ id: "w", path: null, projectId: null })).toBeUndefined();
    expect(plainFolderId(undefined)).toBeUndefined();
  });
});

describe("usePlainFolderWatch", () => {
  it("asks at once, keeps asking, and stops when the folder is linked", async () => {
    await render("w");
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(PLAIN_FOLDER_POLL_MS); });
    expect(refresh).toHaveBeenCalledTimes(2);
    await render(undefined);
    await act(async () => { await vi.advanceTimersByTimeAsync(PLAIN_FOLDER_POLL_MS * 3); });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("follows the screen to another folder", async () => {
    await render("a");
    await render("b");
    expect(refresh.mock.calls).toEqual([["a"], ["b"]]);
  });
});
