// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentAppearance, onAppearance, PALETTE_ATTRIBUTE, useAppearance, useDarkTheme } from "./appearance";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const html = document.documentElement;
const settle = () => new Promise(resolve => setTimeout(resolve));

afterEach(() => { html.className = ""; for (const name of ["data-skin", PALETTE_ATTRIBUTE]) html.removeAttribute(name); vi.restoreAllMocks(); });

describe("what the page looks like", () => {
  it("is a different key for every mode, skin and theme", () => {
    expect(currentAppearance()).toBe("light  ");
    html.className = "dark other";
    expect(currentAppearance()).toBe("dark  ");
    html.setAttribute(PALETTE_ATTRIBUTE, "grove:1");
    expect(currentAppearance()).toBe("dark  grove:1");
    html.dataset.skin = "vibrancy";
    expect(currentAppearance()).toBe("dark vibrancy grove:1");
    // Under Omarchy's skin a theme does not show, so it is not a change either.
    html.dataset.skin = "omarchy";
    expect(currentAppearance()).toBe("dark omarchy ");
  });

  it("tells every listener about a change of each part, and nobody after the last one left", async () => {
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const [one, two] = [vi.fn(), vi.fn()];
    const stopOne = onAppearance(one);
    const stopTwo = onAppearance(two);
    expect(observe).toHaveBeenCalledTimes(1);
    const changes = [() => html.classList.add("dark"), () => { html.dataset.skin = "vibrancy"; }, () => html.setAttribute(PALETTE_ATTRIBUTE, "x")];
    for (const [at, change] of changes.entries()) { change(); await settle(); expect([one, two].map(each => each.mock.calls.length)).toEqual([at + 1, at + 1]); }
    html.setAttribute("lang", "en"); await settle();
    document.body.className = "dark"; await settle();
    expect(one).toHaveBeenCalledTimes(3);
    stopOne();
    expect(disconnect).not.toHaveBeenCalled();
    html.classList.remove("dark"); await settle();
    expect([one, two].map(each => each.mock.calls.length)).toEqual([3, 4]);
    stopTwo();
    expect(disconnect).toHaveBeenCalledTimes(1);
    html.classList.add("dark"); await settle();
    expect(two).toHaveBeenCalledTimes(4);
    // Listening again starts again.
    const stop = onAppearance(one);
    expect(observe).toHaveBeenCalledTimes(2);
    html.classList.remove("dark"); await settle();
    expect(one).toHaveBeenCalledTimes(4);
    stop();
  });

  it("draws a component again, with the mode on its own", async () => {
    const root = createRoot(document.createElement("div"));
    const seen: [string, boolean][] = [];
    const Probe = () => { seen.push([useAppearance(), useDarkTheme()]); return null; };
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { html.classList.add("dark"); await settle(); });
    await act(async () => { html.setAttribute(PALETTE_ATTRIBUTE, "x"); await settle(); });
    expect(seen).toEqual([["light  ", false], ["dark  ", true], ["dark  x", true]]);
    await act(async () => root.unmount());
  });

  it("is light and silent where there is no page", () => {
    vi.stubGlobal("document", undefined);
    try { expect(currentAppearance()).toBe("light"); expect(() => onAppearance(() => {})()).not.toThrow(); } finally { vi.unstubAllGlobals(); }
    vi.stubGlobal("MutationObserver", undefined);
    try { expect(() => onAppearance(() => {})()).not.toThrow(); } finally { vi.unstubAllGlobals(); }
  });
});
