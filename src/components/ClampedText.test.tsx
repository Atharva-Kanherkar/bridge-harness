// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClampedText } from "./ClampedText";

// jsdom has no layout. `lines` is how many lines the text takes at the current
// width; the stubs answer what a browser would for a folded and an open box.
const LINE = 25;
let lines = 1;
let resized: (() => void)[] = [];
const isFolded = (el: HTMLElement) => el.classList.contains("line-clamp-8");
const scrollIntoView = vi.fn();

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  lines = 1; resized = []; scrollIntoView.mockClear();
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => lines * LINE);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return (isFolded(this) ? Math.min(lines, 8) : lines) * LINE; });
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { resized.push(run); } observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const draw = (count: number) => { lines = count; act(() => root.render(<ClampedText>the prompt</ClampedText>)); };
const resizeTo = (count: number) => { lines = count; act(() => resized.forEach(run => run())); };
const button = () => host.querySelector("button");
const box = () => host.querySelector<HTMLElement>("div")!;

describe("ClampedText", () => {
  it("folds a long text, opens it and folds it again", () => {
    draw(20);
    expect(isFolded(box())).toBe(true);
    expect(button()!.textContent).toBe("Show more");
    expect(button()!.getAttribute("aria-expanded")).toBe("false");
    act(() => button()!.click());
    expect(isFolded(box())).toBe(false);
    expect(button()!.textContent).toBe("Show less");
    expect(button()!.getAttribute("aria-expanded")).toBe("true");
    act(() => button()!.click());
    expect(isFolded(box())).toBe(true);
    expect(button()!.textContent).toBe("Show more");
  });

  it.each([1, 8])("leaves a text of %i lines as it is", count => {
    draw(count);
    expect(button()).toBeNull();
    expect(box().hasAttribute("data-clamped")).toBe(false);
  });

  it("does not count a chip standing out of its line as another line", () => {
    draw(3);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => lines * LINE + 2);
    resizeTo(3);
    expect(button()).toBeNull();
  });

  it("offers the button only while the width needs it", () => {
    draw(6);
    resizeTo(12);
    expect(button()!.textContent).toBe("Show more");
    resizeTo(6);
    expect(button()).toBeNull();
  });

  it("drops the button from an open text that now fits in 8 lines, and brings it back", () => {
    draw(12);
    act(() => button()!.click());
    resizeTo(8);
    expect(button()).toBeNull();
    resizeTo(9);
    expect(button()!.textContent).toBe("Show less");
  });

  it("brings a folded prompt back into view, and leaves the scroll alone on opening", () => {
    draw(40);
    act(() => button()!.click());
    expect(scrollIntoView).not.toHaveBeenCalled();
    act(() => button()!.click());
    expect(scrollIntoView.mock.calls).toEqual([[{ block: "nearest", behavior: "instant" }]]);
    expect(scrollIntoView.mock.instances[0]).toBe(box());
  });
});
