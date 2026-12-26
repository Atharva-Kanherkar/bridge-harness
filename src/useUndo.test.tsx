// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UNDO_SECONDS, useUndo, type Undo } from "./useUndo";

let root: Root;
let undo: Undo;
let onError: ReturnType<typeof vi.fn>;

function Probe() {
  const current = useUndo(onError);
  useLayoutEffect(() => { undo = current; }, [current]);
  return null;
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const job = (id: string, run = vi.fn(async () => {})) => ({ ids: [id], message: `Forgot ${id}`, failure: "Couldn't forget it.", run });

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  onError = vi.fn();
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
});
afterEach(() => {
  act(() => root.unmount());
  document.documentElement.removeAttribute("style");
  vi.useRealTimers();
});

it("hides at once and sends when the time is up", async () => {
  const forget = job("a");
  act(() => undo.later(forget));
  expect([...undo.hidden]).toEqual(["a"]);
  expect(undo.notice).toMatchObject({ message: "Forgot a", seconds: UNDO_SECONDS });
  await pass(UNDO_SECONDS * 1000 - 1);
  expect(forget.run).not.toHaveBeenCalled();
  await pass(1);
  expect(forget.run).toHaveBeenCalledTimes(1);
  expect(undo.notice).toBeUndefined();
  expect([...undo.hidden]).toEqual(["a"]);
});

it("undo shows it again and sends nothing", async () => {
  const forget = job("a");
  act(() => undo.later(forget));
  act(() => undo.undo());
  await pass(UNDO_SECONDS * 2000);
  expect(undo.hidden.size).toBe(0);
  expect(forget.run).not.toHaveBeenCalled();
});

it("a second change sends the first, and undo takes back only the second", async () => {
  const [first, second] = [job("a"), job("b")];
  act(() => undo.later(first));
  act(() => undo.later(second));
  await pass(0);
  expect(first.run).toHaveBeenCalledTimes(1);
  act(() => undo.undo());
  await pass(UNDO_SECONDS * 2000);
  expect([...undo.hidden]).toEqual(["a"]);
  expect(second.run).not.toHaveBeenCalled();
});

it("sends what waits when the screen goes, and when the page does", async () => {
  const [first, second] = [job("a"), job("b")];
  act(() => undo.later(first));
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  expect(first.run).toHaveBeenCalledTimes(1);
  act(() => undo.later(second));
  act(() => root.unmount());
  expect(second.run).toHaveBeenCalledTimes(1);
  root = createRoot(document.createElement("div"));
});

it("shows it again and says why when the change is refused", async () => {
  act(() => undo.later(job("a", vi.fn(async () => { throw new Error("no"); }))));
  await pass(UNDO_SECONDS * 1000);
  expect(undo.hidden.size).toBe(0);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("a row that can come back is not kept hidden once it has left its list", async () => {
  await act(async () => { await undo.now({ ids: ["a"], failure: "", run: async () => {}, returns: true }); });
  expect(undo.hidden.size).toBe(0);
  await act(async () => { await undo.now({ ids: ["b"], failure: "", run: async () => {} }); });
  expect([...undo.hidden]).toEqual(["b"]);
});

it("a list that reloads waits until the row has folded away", async () => {
  document.documentElement.style.setProperty("--duration-slow", "300ms");
  const landed = vi.fn();
  act(() => undo.later(job("a")));
  void undo.folded().then(landed);
  await pass(200);
  expect(landed).not.toHaveBeenCalled();
  await pass(110);
  expect(landed).toHaveBeenCalled();
});
