// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readRotatingHeadline, ROTATING_HEADLINE_STORAGE_KEY, useRotatingHeadline, writeRotatingHeadline } from "./greetingSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("is off until someone turns it on", () => {
  expect(readRotatingHeadline()).toBe(false);
  localStorage.setItem(ROTATING_HEADLINE_STORAGE_KEY, "maybe");
  expect(readRotatingHeadline()).toBe(false);
  writeRotatingHeadline(true);
  expect(readRotatingHeadline()).toBe(true);
});

it("treats a storage failure as the default rather than an error", () => {
  expect(readRotatingHeadline({ getItem: () => { throw new Error("denied"); } })).toBe(false);
  expect(() => writeRotatingHeadline(true, { setItem: () => { throw new Error("denied"); } })).not.toThrow();
});

it("applies a flip to every mounted screen at once", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  let flip: (next: boolean) => void = () => undefined;
  const Setter = () => { flip = useRotatingHeadline()[1]; return null; };
  const Reader = () => String(useRotatingHeadline()[0]);
  act(() => root.render([createElement(Setter, { key: "setter" }), createElement(Reader, { key: "reader" })]));
  expect(host.textContent).toBe("false");
  act(() => flip(true));
  expect(host.textContent).toBe("true");
  act(() => root.unmount());
});
