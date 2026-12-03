// @vitest-environment jsdom
import { act, useEffect } from "react";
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
