// @vitest-environment jsdom
import { act, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MenuItem, MenuPanel, useMenuPanel, type MenuPanelController } from "./menu-panel";

let host: HTMLDivElement, root: Root;
let controller: MenuPanelController<HTMLButtonElement>;
const picked = vi.fn();

function Harness({ expose }: { expose: (value: MenuPanelController<HTMLButtonElement>) => void }) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 200, height: 120 });
  useEffect(() => expose(menu));
  return <>
    {/* oxlint-disable-next-line bridge/no-raw-controls -- a bare focus target for the test */}
    <button type="button" data-origin>origin</button>
    <MenuPanel controller={menu} label="Context">
      <MenuItem label="First" onClick={picked} />
      <MenuItem label="Second" onClick={picked} />
    </MenuPanel>
  </>;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
  picked.mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const panel = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Context"]');

it("opens at the pointer and keeps the panel on screen", async () => {
  await act(async () => root.render(<Harness expose={value => { controller = value; }} />));
  await act(async () => controller.openAt({ x: 120, y: 90 }));
  expect(panel()?.style.left).toBe("120px");
  expect(panel()?.style.top).toBe("90px");
  await act(async () => controller.close());
  await act(async () => controller.openAt({ x: 790, y: 590 }));
  expect(panel()?.style.left).toBe(`${800 - 200 - 8}px`);
  expect(panel()?.style.top).toBe(`${600 - 120 - 8}px`);
  await act(async () => controller.close());
  await act(async () => controller.openAt({ x: -40, y: -10 }));
  expect(panel()?.style.left).toBe("8px");
  expect(panel()?.style.top).toBe("8px");
});

it("returns focus to the element that had it when the context menu opened", async () => {
  await act(async () => root.render(<Harness expose={value => { controller = value; }} />));
  const origin = host.querySelector<HTMLButtonElement>("[data-origin]")!;
  origin.focus();
  await act(async () => controller.openAt({ x: 10, y: 10 }));
  expect(document.activeElement?.textContent).toBe("First");
  await act(async () => { panel()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(origin);
});

it("returns focus to an explicit element after an item is picked", async () => {
  await act(async () => root.render(<Harness expose={value => { controller = value; }} />));
  const origin = host.querySelector<HTMLButtonElement>("[data-origin]")!;
  await act(async () => controller.openAt({ x: 10, y: 10 }, origin));
  await act(async () => { [...panel()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')][1].click(); });
  expect(picked).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(origin);
});

it("focuses the first menu item even when a different element was focused before openAt", async () => {
  await act(async () => root.render(<Harness expose={value => { controller = value; }} />));
  const origin = host.querySelector<HTMLButtonElement>("[data-origin]")!;
  const elsewhere = document.createElement("textarea");
  host.append(elsewhere);
  elsewhere.focus();
  expect(document.activeElement).toBe(elsewhere);

  await act(async () => controller.openAt({ x: 10, y: 10 }, origin));
  expect(document.activeElement?.textContent).toBe("First");

  await act(async () => { panel()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(origin);
});

it("does not steal focus when the picked item moves focus to a new control", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  const flushFrames = async () => {
    await act(async () => {
      while (frames.length) frames.shift()!(0);
    });
  };
  await act(async () => root.render(<Harness expose={value => { controller = value; }} />));
  const nextInput = document.createElement("input");
  host.append(nextInput);
  picked.mockImplementationOnce(() => {
    controller.close();
    nextInput.focus();
  });

  const origin = host.querySelector<HTMLButtonElement>("[data-origin]")!;
  await act(async () => controller.openAt({ x: 10, y: 10 }, origin));
  await flushFrames();
  expect(document.activeElement?.textContent).toBe("First");

  await act(async () => { panel()!.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click(); });
  await flushFrames();
  expect(document.activeElement).toBe(nextInput);
});

it("opens beside its trigger on the side with room and follows it", async () => {
  let resized = () => {};
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
  let rect = new DOMRect(300, 500, 80, 28);
  function Beside() {
    const menu = useMenuPanel<HTMLButtonElement>({ width: 200, height: 400, beside: true });
    return <>
      {/* oxlint-disable-next-line bridge/no-raw-controls -- a bare trigger for the test */}
      <button type="button" data-trigger ref={menu.triggerRef} onClick={menu.toggle}>open</button>
      <MenuPanel controller={menu} label="Context"><MenuItem label="First" onClick={picked} /></MenuPanel>
    </>;
  }
  await act(async () => root.render(<Beside />));
  const trigger = host.querySelector<HTMLButtonElement>("[data-trigger]")!;
  trigger.getBoundingClientRect = () => rect;
  let onTop: Element = trigger;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => onTop });
  await act(async () => trigger.click());
  expect(panel()?.style).toMatchObject({ left: "300px", top: "", bottom: "106px", maxHeight: "400px" });

  rect = new DOMRect(700, 100, 80, 28);
  await act(async () => resized());
  expect(panel()?.style).toMatchObject({ left: "592px", top: "134px", bottom: "", maxHeight: "400px" });

  Object.defineProperty(window, "innerHeight", { configurable: true, value: 400 });
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(panel()?.style.maxHeight).toBe("258px");

  onTop = document.body;
  await act(async () => resized());
  expect(panel()).toBeNull();
  Reflect.deleteProperty(document, "elementFromPoint");
});

function Anchored() {
  const anchor = useRef<HTMLButtonElement>(null);
  const menu = useMenuPanel<HTMLButtonElement>({ width: 200, height: 120, anchorTo: anchor });
  return <>
    {/* oxlint-disable-next-line bridge/no-raw-controls -- a bare trigger drawn by another control */}
    <button type="button" ref={anchor} data-anchor onClick={menu.toggle}>Options</button>
    <MenuPanel controller={menu} label="Context"><MenuItem label="First" onClick={picked} /></MenuPanel>
  </>;
}

it("anchors to a trigger another control draws and hands focus back to it", async () => {
  await act(async () => root.render(<Anchored />));
  const anchor = host.querySelector<HTMLButtonElement>("[data-anchor]")!;
  anchor.getBoundingClientRect = () => ({ left: 300, right: 360, top: 100, bottom: 130, width: 60, height: 30, x: 300, y: 100, toJSON: () => ({}) });
  anchor.focus();
  await act(async () => anchor.click());
  expect(panel()?.style.left).toBe(`${360 - 200}px`);
  expect(panel()?.style.top).toBe(`${130 + 6}px`);
  await act(async () => { panel()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(anchor);
});
