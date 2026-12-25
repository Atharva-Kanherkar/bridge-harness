// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DisclosureRow, Reveal } from "./disclosure";

let root: Root;
let host: HTMLDivElement;
let duration = "0s";

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  duration = "0s";
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const style = real(element, pseudo);
    return new Proxy(style, { get: (target, key) => key === "transitionDuration" ? duration : Reflect.get(target, key) });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const reveal = () => host.querySelector<HTMLElement>('[data-slot="reveal"]');
const show = (open: boolean) => act(() => root.render(<Reveal open={open}><p>Inside</p></Reveal>));

it("mounts what it shows only while it is open", () => {
  show(false);
  expect(reveal()).toBeNull();
  show(true);
  expect(reveal()!.textContent).toBe("Inside");
  show(false);
  expect(reveal()).toBeNull();
});

it("stays until it has finished closing, and can turn around half way", () => {
  vi.useFakeTimers();
  duration = "0.24s, 0.24s";
  show(true);
  show(false);
  expect(reveal()!.className).toContain("grid-rows-[0fr]");
  act(() => vi.advanceTimersByTime(150));
  expect(reveal()).not.toBeNull();
  show(true);
  act(() => vi.advanceTimersByTime(1000));
  expect(reveal()!.className).toContain("grid-rows-[1fr]");
  show(false);
  act(() => vi.advanceTimersByTime(1000));
  expect(reveal()).toBeNull();
});

it("clips only while it moves, so menus and focus rings inside are whole", () => {
  vi.useFakeTimers();
  duration = "0.24s";
  show(false);
  show(true);
  const inner = () => reveal()!.firstElementChild!.className;
  expect(inner()).toContain("overflow-hidden");
  act(() => vi.advanceTimersByTime(1000));
  expect(inner()).toContain("overflow-visible");
});

it("a row says whether it is open and names what it opened", () => {
  const onToggle = vi.fn();
  const draw = (open: boolean) => act(() => root.render(<DisclosureRow title="Title" open={open} onToggle={onToggle}>Story</DisclosureRow>));
  draw(false);
  const button = host.querySelector("button")!;
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.hasAttribute("aria-controls")).toBe(false);
  act(() => button.click());
  expect(onToggle).toHaveBeenCalledTimes(1);
  draw(true);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(button.getAttribute("aria-controls")!)!.textContent).toBe("Story");
});

it("a row's own buttons do not open it, and one with nothing to open has no button", () => {
  const onToggle = vi.fn();
  act(() => root.render(<DisclosureRow title="Title" onToggle={onToggle} end={<button type="button">Keep</button>}>Story</DisclosureRow>));
  act(() => [...host.querySelectorAll("button")].find(button => button.textContent === "Keep")!.click());
  expect(onToggle).not.toHaveBeenCalled();
  act(() => root.render(<DisclosureRow title="Title" />));
  expect(host.querySelector("button")).toBeNull();
  expect(host.querySelector('[data-slot="disclosure-chevron"]')).toBeNull();
});
