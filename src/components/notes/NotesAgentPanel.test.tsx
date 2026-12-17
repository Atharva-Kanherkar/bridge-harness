// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotesAgentPanel, PAGE_MIN, PANEL_DEFAULT, PANEL_MAX, PANEL_MIN } from "./NotesAgentPanel";

const KEY = "bridge.notes.chatWidth";
let host: HTMLDivElement;
let root: Root;
let store: Map<string, string>;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const Chat = vi.fn(() => <p>chat</p>);
const mount = () => {
  const chat = <Chat />;
  act(() => root.render(<div><main /><NotesAgentPanel listOpen>{chat}</NotesAgentPanel></div>));
};
const panel = () => host.querySelector<HTMLElement>("aside")!;
const handle = () => host.querySelector<HTMLElement>('[role="separator"]')!;
const width = () => Number.parseInt(panel().style.getPropertyValue("--panel-w"), 10);
const pointer = (type: string, clientX: number, init: PointerEventInit = {}) =>
  act(() => { handle().dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX, ...init })); });
const key = (name: string) => act(() => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
/** Lay the page and the panel out at these widths. */
const layout = (page: number, drawn: number) => vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
  return { width: this.tagName === "MAIN" ? page : drawn } as DOMRect;
});

it("opens at the default width and stores nothing until it is resized", () => {
  mount();
  expect(width()).toBe(PANEL_DEFAULT);
  expect(handle().getAttribute("aria-valuenow")).toBe(String(PANEL_DEFAULT));
  expect(store.has(KEY)).toBe(false);
});

it("widens when its edge is dragged left, and keeps that width next time", () => {
  mount();
  pointer("pointerdown", 900);
  pointer("pointermove", 800);
  expect(width()).toBe(PANEL_DEFAULT + 100);
  pointer("pointerup", 800);
  expect(store.get(KEY)).toBe(String(PANEL_DEFAULT + 100));
  pointer("pointermove", 500);
  expect(width()).toBe(PANEL_DEFAULT + 100);
  act(() => root.unmount());
  root = createRoot(host);
  mount();
  expect(width()).toBe(PANEL_DEFAULT + 100);
});

it("does not redraw the chat while it is dragged", () => {
  mount();
  Chat.mockClear();
  pointer("pointerdown", 900);
  pointer("pointermove", 850);
  pointer("pointermove", 800);
  pointer("pointerup", 800);
  expect(Chat).not.toHaveBeenCalled();
});

it("ignores other buttons and other pointers", () => {
  mount();
  pointer("pointerdown", 900, { button: 2 });
  pointer("pointermove", 800);
  expect(width()).toBe(PANEL_DEFAULT);
  pointer("pointerdown", 900);
  pointer("pointermove", 800, { pointerId: 2 });
  expect(width()).toBe(PANEL_DEFAULT);
});

it("stays between its bounds and leaves the page its minimum", () => {
  mount();
  pointer("pointerdown", 900);
  pointer("pointermove", -2000);
  expect(width()).toBe(PANEL_MAX);
  pointer("pointermove", 4000);
  expect(width()).toBe(PANEL_MIN);
  pointer("pointerup", 4000);
  layout(500, 384);
  pointer("pointerdown", 900);
  pointer("pointermove", 0);
  expect(width()).toBe(384 + 500 - PAGE_MIN);
});

it("resizes from what is drawn when the window shows less than was chosen", () => {
  store.set(KEY, "700");
  mount();
  layout(PAGE_MIN, 450);
  key("ArrowRight");
  expect(width()).toBe(434);
});

it("answers the keyboard and resets on a double click", () => {
  mount();
  key("ArrowLeft");
  expect(width()).toBe(PANEL_DEFAULT + 16);
  key("End");
  expect(width()).toBe(PANEL_MAX);
  key("Home");
  expect(width()).toBe(PANEL_MIN);
  expect(store.get(KEY)).toBe(String(PANEL_MIN));
  act(() => { handle().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(width()).toBe(PANEL_DEFAULT);
  expect(store.get(KEY)).toBe(String(PANEL_DEFAULT));
});

it("falls back to the default when the stored width is not a number", () => {
  store.set(KEY, "wide");
  mount();
  expect(width()).toBe(PANEL_DEFAULT);
});
