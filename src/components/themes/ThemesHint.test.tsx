// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { themes } from "../../themes/store";
import { ThemesHint } from "./ThemesHint";

let container: HTMLDivElement;
let root: Root;
const open = vi.fn();
const store = new Map<string, string>();
const hint = () => container.querySelector('aside[aria-label="Themes"]');
const press = (name: string) => act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === name)!.click(); });
const show = async () => {
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => { root.render(<ThemesHint onOpen={open} />); });
};
beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store.clear();
  open.mockClear();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } });
  await themes.refresh();
  await themes.useDefault();
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });

it("shows once: opening Themes or dismissing it puts it away for good", async () => {
  for (const [button, opened] of [["Dismiss", 0], ["Open Themes", 1]] as const) {
    store.clear();
    await show();
    expect(hint()).toBeTruthy();
    await press(button);
    expect([hint(), open.mock.calls.length]).toEqual([null, opened]);
    await act(async () => root.unmount());
    await show();
    expect(hint()).toBeNull();
  }
});

it("does not tell somebody who has a theme on, or without storage, where it would come back every time", async () => {
  await themes.pick("dark", "ocean");
  await show();
  expect(hint()).toBeNull();
  await act(async () => { await themes.useDefault(); });
  vi.stubGlobal("localStorage", { getItem: () => { throw new Error("denied"); } });
  await act(async () => root.unmount());
  await show();
  expect(hint()).toBeNull();
});
