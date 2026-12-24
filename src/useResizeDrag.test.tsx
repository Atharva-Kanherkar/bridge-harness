// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useResizeDrag } from "./useResizeDrag";

let host: HTMLDivElement;
let root: Root;
let frames: Map<number, FrameRequestCallback>;
const onResize = vi.fn();
const onCommit = vi.fn();

function Handle({ enabled = true }: { enabled?: boolean }) {
  const { dragging, handlers } = useResizeDrag<HTMLDivElement>({ width: 300, edge: "right", enabled, onResize, onCommit });
  return <div data-handle="" data-dragging={dragging} {...handlers} />;
}

const handle = () => host.querySelector<HTMLElement>("[data-handle]")!;
const send = (type: string, clientX: number, init: PointerEventInit = {}) => act(() => {
  handle().dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: 1, clientX, ...init }));
});
const paint = () => act(() => {
  const due = [...frames.values()];
  frames.clear();
  due.forEach(frame => frame(0));
});

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  frames = new Map();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++id, callback); return id; });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => { frames.delete(frame); });
  onResize.mockClear();
  onCommit.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<Handle />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("resizes once a frame and commits once, on release", () => {
  send("pointerdown", 100);
  expect(document.body.style.cursor).toBe("col-resize");
  send("pointermove", 110);
  send("pointermove", 125);
  expect(onResize).not.toHaveBeenCalled();
  paint();
  expect(onResize.mock.calls).toEqual([[325]]);
  send("pointermove", 130);
  send("pointerup", 140, { buttons: 0 });
  paint();
  expect(onResize).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls).toEqual([[340]]);
  expect(document.body.style.cursor).toBe("");
});

it("ignores the other buttons and a Ctrl-click", () => {
  send("pointerdown", 100, { button: 2, buttons: 2 });
  send("pointerdown", 100, { ctrlKey: true });
  send("pointermove", 150);
  paint();
  expect(handle().dataset.dragging).toBe("false");
  expect(onResize).not.toHaveBeenCalled();
});

it("commits nothing when the pointer never moved", () => {
  send("pointerdown", 100);
  send("pointerup", 100, { buttons: 0 });
  expect(onCommit).not.toHaveBeenCalled();
});

it.each([
  ["a cancelled pointer", () => send("pointercancel", 0)],
  ["a release outside the window", () => send("pointermove", 400, { buttons: 0 })],
  ["the window losing focus", () => act(() => { window.dispatchEvent(new Event("blur")); })],
  ["the handle going away", () => act(() => root.render(<Handle enabled={false} />))],
])("ends on %s and keeps the last width", (_name, interrupt) => {
  send("pointerdown", 100);
  send("pointermove", 120);
  interrupt();
  expect(onCommit.mock.calls).toEqual([[320]]);
  expect(document.body.style.cursor).toBe("");
  send("pointermove", 200);
  paint();
  expect(onResize).not.toHaveBeenCalled();
});
