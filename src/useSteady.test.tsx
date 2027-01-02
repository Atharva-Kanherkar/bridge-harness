// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useMoving, useSteady } from "./useSteady";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

function Steady({ id, value }: { id: string; value: string }) {
  return <>{useSteady(id, value, 400)}</>;
}
function Moving({ mark }: { mark?: string }) {
  return <>{String(useMoving(mark, 1_000))}</>;
}

it("holds an id for its time, skips what came and went, and lets its value through", () => {
  const show = (id: string, value = id) => act(() => root.render(<Steady id={id} value={value} />));
  show("a", "a1");
  show("a", "a2");
  expect(host.textContent).toBe("a2");
  pass(300);
  show("b");
  show("c");
  expect(host.textContent).toBe("a2");
  pass(100);
  expect(host.textContent).toBe("c");
  pass(400);
  show("d");
  expect(host.textContent).toBe("d");
});

it("moves while its mark changes, and is still once it has not for a while", () => {
  const show = (mark?: string) => act(() => root.render(<Moving mark={mark} />));
  show();
  expect(host.textContent).toBe("false");
  show("1");
  expect(host.textContent).toBe("true");
  pass(900);
  show("2");
  pass(999);
  expect(host.textContent).toBe("true");
  pass(1);
  expect(host.textContent).toBe("false");
  show("3");
  expect(host.textContent).toBe("true");
  show();
  expect(host.textContent).toBe("false");
});
