// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { MOST_FETCHED, pictureFrom, pictureUrl, usePicture } from "./pictures";

let made = 0;
/** A picture no other test has asked for. */
const fresh = () => `assets/${(0xabc0000 + ++made).toString(16).padStart(16, "0")}.png`;
const themeWith = (id: string) => ({ picture: { id, dim: 0, blur: 0, solid: 86, x: 50, y: 50 } });
const png = (data = "AA==") => ({ mime: "image/png", data });
let root: Root;
let container: HTMLDivElement;
function Shown({ id }: { id: string }) {
  return createElement("output", null, usePicture(id) ?? "nothing");
}
const show = (id: string) => act(async () => { root.render(createElement(Shown, { id })); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.spyOn(bridgeApi, "readNoteAsset").mockRejectedValue(new Error("not on this Mac"));
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a picture that is not on this Mac", () => {
  it("shows once there is a place to read it, also when it was asked for before", async () => {
    const id = fresh();
    await show(id);
    expect(container.textContent).toBe("nothing");
    await act(async () => { pictureFrom(themeWith(id), async () => png()); });
    expect(container.textContent).toBe("data:image/png;base64,AA==");
  });

  it("is asked for again when the read failed, and not for ever", async () => {
    const id = fresh();
    const read = vi.fn<() => Promise<{ mime: string; data: string }>>().mockRejectedValue(new Error("offline"));
    pictureFrom(themeWith(id), read);
    await show(id);
    await pass(2_000);
    expect([read.mock.calls.length, container.textContent]).toEqual([2, "nothing"]);
    read.mockResolvedValueOnce(png("BB=="));
    await pass(10_000);
    expect([read.mock.calls.length, container.textContent]).toEqual([3, "data:image/png;base64,BB=="]);

    const never = fresh();
    const failing = vi.fn().mockRejectedValue(new Error("gone"));
    pictureFrom(themeWith(never), failing);
    await show(never);
    await pass(3_600_000);
    expect(failing).toHaveBeenCalledTimes(4);
  });

  it("asks no more once nobody looks", async () => {
    const id = fresh();
    const read = vi.fn().mockRejectedValue(new Error("offline"));
    pictureFrom(themeWith(id), read);
    await show(id);
    await show("scene:ridge");
    await pass(3_600_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("is kept while there is room, and the one used last stays longest", async () => {
    const third = "A".repeat(MOST_FETCHED / 3);
    const pictures = [fresh(), fresh(), fresh()].map(id => ({ id, read: vi.fn(async () => png(third)) }));
    for (const { id, read } of pictures) pictureFrom(themeWith(id), read);
    const [first, second, last] = pictures;
    await pictureUrl(first.id);
    await pictureUrl(second.id);
    await pictureUrl(first.id);
    expect(first.read).toHaveBeenCalledTimes(1);
    await pictureUrl(last.id);
    await pictureUrl(first.id);
    await pictureUrl(second.id);
    expect(pictures.map(({ read }) => read.mock.calls.length)).toEqual([1, 2, 1]);
  });
});
