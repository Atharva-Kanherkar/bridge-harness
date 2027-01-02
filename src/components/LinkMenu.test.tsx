// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const open = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock("@tauri-apps/plugin-shell", () => ({ open }));

import { chooseLink } from "../externalLinks";
import { LinkMenu, type LinkMenuProps } from "./LinkMenu";

let host: HTMLDivElement, root: Root, link: HTMLAnchorElement;
const inBridge = vi.fn();
const onError = vi.fn();
const copied = vi.fn(async (_text: string) => {});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copied } });
  host = document.createElement("div");
  link = document.createElement("a");
  document.body.append(host, link);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  Reflect.deleteProperty(navigator, "platform");
  Reflect.deleteProperty(navigator, "clipboard");
  vi.clearAllMocks();
  open.mockImplementation(async () => {});
});

const mount = (bridgeTarget: LinkMenuProps["bridgeTarget"]) => act(async () => root.render(<LinkMenu bridgeTarget={bridgeTarget} onError={onError} />));
const choose = (url: string, direct = false) => act(async () => { await chooseLink({ url, beside: link, direct }); });
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const rows = () => [...(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
const row = (label: string) => rows().find(item => item.textContent?.includes(label))!;
const pick = (label: string) => act(async () => row(label).click());

describe("the link menu", () => {
  it("shows the address and leads with the browser for an ordinary site", async () => {
    await mount(() => ({ leads: false, open: inBridge }));
    await choose("https://example.com/docs");

    expect(menu()!.textContent).toContain("https://example.com/docs");
    expect(rows().map(item => item.textContent)).toEqual(["Open in browser⌘ click", "Open in Bridge", "Copy link"]);
    expect(open).not.toHaveBeenCalled();

    await pick("Open in browser");
    expect(open).toHaveBeenCalledWith("https://example.com/docs");
    expect(menu()).toBeNull();
  });

  it("leads with Bridge when Bridge is the better place", async () => {
    await mount(() => ({ leads: true, open: inBridge }));
    await choose("http://localhost:1420/");

    expect(rows().map(item => item.textContent)).toEqual(["Open in Bridge⌘ click", "Open in browser", "Copy link"]);
    await pick("Open in Bridge");
    expect(inBridge).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it("offers only the browser when nothing on screen can show the link", async () => {
    await mount(() => undefined);
    await choose("http://localhost:1420/");
    expect(rows().map(item => item.textContent)).toEqual(["Open in browser⌘ click", "Copy link"]);
  });

  it("takes the first row without asking on a Command-click", async () => {
    await mount(url => ({ leads: url.includes("localhost"), open: inBridge }));
    await choose("http://localhost:1420/", true);
    expect(inBridge).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();

    await choose("https://example.com/", true);
    expect(inBridge).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith("https://example.com/");
    expect(menu()).toBeNull();
  });

  it("copies and says so without closing", async () => {
    await mount(() => undefined);
    await choose("https://example.com/docs");
    await pick("Copy link");
    expect(copied).toHaveBeenCalledWith("https://example.com/docs");
    expect(row("Copied")).toBeDefined();
  });

  it("shows the last link clicked when an earlier one answers late", async () => {
    let answer = (_target: undefined) => {};
    await mount(url => url.includes("slow") ? new Promise(resolve => { answer = resolve; }) : undefined);
    const slow = chooseLink({ url: "https://github.com/slow", beside: link, direct: false });
    await choose("https://example.com/fast");
    await act(async () => { answer(undefined); await slow; });
    expect(menu()!.textContent).toContain("https://example.com/fast");
  });

  it("stays closed when the link left the screen during the wait", async () => {
    let answer = (_target: undefined) => {};
    await mount(() => new Promise(resolve => { answer = resolve; }));
    const waiting = chooseLink({ url: "https://github.com/slow", beside: link, direct: false });
    link.remove();
    await act(async () => { answer(undefined); await waiting; });
    expect(menu()).toBeNull();
  });

  it("reports a browser that would not open", async () => {
    open.mockRejectedValue(new Error("denied"));
    await mount(() => undefined);
    await choose("https://example.com/");
    await pick("Open in browser");
    expect(onError).toHaveBeenCalledOnce();
  });
});
