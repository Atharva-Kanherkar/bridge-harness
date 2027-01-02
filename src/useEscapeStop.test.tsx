// @vitest-environment jsdom
import { act, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscapeStopBehavior } from "./escapeStopSettings";
import { ESCAPE_STOP_MS, useEscapeStop } from "./useEscapeStop";

let container: HTMLDivElement;
let root: Root;
const onStop = vi.fn();

function Chat({ target, menu, behavior = "confirm" }: { target?: string; menu?: boolean; behavior?: EscapeStopBehavior }) {
  const composer = useRef<HTMLTextAreaElement>(null);
  const armed = useEscapeStop({ target, behavior, composer, onStop });
  const [menuOpen, setMenuOpen] = useState(!!menu);
  useEffect(() => {
    const close = () => flushSync(() => setMenuOpen(false));
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, []);
  return <>
    <output>{armed ? "armed" : "idle"}</output>
    <div data-composer-frame=""><textarea ref={composer} /><button id="stop" /></div>
    <div data-conversation-content=""><button id="row" /><input id="comment" /></div>
    <div data-terminal-workspace=""><textarea id="terminal" /></div>
    {menuOpen && <div role="menu" />}
    <div role="dialog" aria-hidden="true" />
  </>;
}

const render = (props: Parameters<typeof Chat>[0]) => act(() => root.render(<Chat {...props} />));
const armed = () => container.querySelector("output")!.textContent === "armed";
const at = (selector: string) => container.querySelector(selector)!;
function press(target: Element = at("[data-composer-frame] textarea"), init: KeyboardEventInit = {}) {
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init })); });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  onStop.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("Escape twice stops the turn", () => {
  it("arms on the first press and stops once on the second", () => {
    render({ target: "a" });
    press();
    expect(armed()).toBe(true);
    expect(onStop).not.toHaveBeenCalled();
    press();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(armed()).toBe(false);
  });

  it("starts over once the wait runs out", () => {
    render({ target: "a" });
    press();
    act(() => vi.advanceTimersByTime(ESCAPE_STOP_MS - 1));
    expect(armed()).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(armed()).toBe(false);
    press();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("does nothing with no turn to stop", () => {
    render({});
    press();
    press();
    expect(armed()).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("never carries the first press to another turn", () => {
    render({ target: "a" });
    press();
    render({ target: "b" });
    expect(armed()).toBe(false);
    press();
    expect(onStop).not.toHaveBeenCalled();
    expect(armed()).toBe(true);
  });

  it("is not fooled by a held key", () => {
    render({ target: "a" });
    press();
    press(undefined, { repeat: true });
    press(undefined, { repeat: true });
    expect(onStop).not.toHaveBeenCalled();
  });

  it("starts over when another key comes between", () => {
    render({ target: "a" });
    press();
    press(undefined, { key: "a" });
    expect(armed()).toBe(false);
    press();
    expect(onStop).not.toHaveBeenCalled();
  });

  it.each([["isComposing", { isComposing: true }], ["the legacy key code", { keyCode: 229 }]])("leaves an IME conversion alone, told by %s", (_name, init) => {
    render({ target: "a" });
    press(undefined, init);
    press(undefined, init);
    expect(armed()).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("does not count a press that closes a layer, even one gone before the event reaches the window", () => {
    render({ target: "a", menu: true });
    press();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(armed()).toBe(false);
    press();
    expect(armed()).toBe(true);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("does not count a press something else claimed", () => {
    render({ target: "a" });
    const claim = (event: Event) => event.preventDefault();
    document.addEventListener("keydown", claim);
    press();
    document.removeEventListener("keydown", claim);
    expect(armed()).toBe(false);
  });

  it.each(["#terminal", "#comment", "#row", "#stop"])("answers only in the message box, not in %s", selector => {
    render({ target: "a" });
    press(at(selector));
    press(at(selector));
    expect(armed()).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("stops on the first press when set to once", () => {
    render({ target: "a", behavior: "stop" });
    press();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(armed()).toBe(false);
  });

  it("never stops when set to do nothing", () => {
    render({ target: "a", behavior: "ignore" });
    press();
    press();
    expect(armed()).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
  });
});
