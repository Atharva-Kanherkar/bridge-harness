// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Shell } from "./Shell";
import { cleanup, click, ORG, render } from "./test/harness";

/** Node's own `localStorage` shadows jsdom's in some versions, so the test brings one. */
function memoryStorage(): Storage {
  const kept = new Map<string, string>();
  return {
    get length() {
      return kept.size;
    },
    clear: () => kept.clear(),
    getItem: (key) => kept.get(key) ?? null,
    key: (index) => [...kept.keys()][index] ?? null,
    removeItem: (key) => void kept.delete(key),
    setItem: (key, value) => void kept.set(key, value),
  };
}

const show = () =>
  render(
    <Shell org={ORG} orgs={[ORG]} slugs={new Set(["overview", "people", "sessions"])} slug="people" email="ada@acme.test" onSignOut={() => {}} onNewOrganization={() => {}}>
      <p>Page</p>
    </Shell>,
  );
const handle = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize sidebar"]')!;
const sidebar = (host: HTMLElement) => host.querySelector<HTMLElement>("#console-sidebar")!;
const width = (host: HTMLElement) => [handle(host).getAttribute("aria-valuenow"), sidebar(host).style.getPropertyValue("--sidebar-width")];
const press = (host: HTMLElement, key: string) => act(async () => void handle(host).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const pointer = (host: HTMLElement, type: string, clientX: number) =>
  act(async () => {
    // jsdom has no PointerEvent, and React reads its fields off any event of the name.
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
    Object.defineProperty(event, "pointerId", { value: 1 });
    handle(host).dispatchEvent(event);
  });
const button = (name: string) => document.querySelector<HTMLElement>(`button[aria-label="${name}"]`)!;

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  HTMLElement.prototype.setPointerCapture = () => {};
  window.history.replaceState(null, "", "/org_1/people");
});
afterEach(async () => {
  await cleanup();
  vi.unstubAllGlobals();
});

describe("console sidebar", () => {
  it("is resized from the keyboard, inside its limits", async () => {
    const host = await show();
    expect(width(host)).toEqual(["240", "240px"]);
    await press(host, "ArrowRight");
    expect(width(host)).toEqual(["256", "256px"]);
    await press(host, "End");
    await press(host, "ArrowRight");
    expect(width(host)).toEqual([handle(host).getAttribute("aria-valuemax"), "400px"]);
    await press(host, "Home");
    await press(host, "ArrowLeft");
    expect(width(host)).toEqual([handle(host).getAttribute("aria-valuemin"), "200px"]);
  });

  it("follows a drag, keeps the width for next time, and goes back on a double click", async () => {
    let host = await show();
    await pointer(host, "pointerdown", 240);
    await pointer(host, "pointermove", 300);
    expect(width(host)[0]).toBe("300");
    await pointer(host, "pointerup", 300);
    await pointer(host, "pointermove", 390);
    expect(width(host)[0]).toBe("300");
    await cleanup();

    host = await show();
    expect(width(host)).toEqual(["300", "300px"]);
    await act(async () => void handle(host).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(width(host)[0]).toBe("240");
  });

  it("starts at its own width when what was kept is not one, or the browser keeps nothing", async () => {
    localStorage.setItem("bridge.console.sidebarWidth", "wide");
    expect(width(await show())[0]).toBe("240");
    await cleanup();
    localStorage.setItem("bridge.console.sidebarWidth", "9000");
    expect(width(await show())[0]).toBe("400");
    await cleanup();
    vi.stubGlobal("localStorage", undefined);
    expect(width(await show())[0]).toBe("240");
  });

  it("opens as a drawer that holds the keyboard, and closes on Escape, its button, the page behind or a choice", async () => {
    const host = await show();
    const page = () => host.querySelector("main")!.parentElement!;
    const isOpen = () => button("Open navigation").getAttribute("aria-expanded") === "true" && page().hasAttribute("inert");
    expect(isOpen()).toBe(false);
    for (const close of [
      () => act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))),
      () => click(button("Close navigation")),
      () => click(host.querySelector<HTMLElement>('[data-slot="sidebar-backdrop"]')!),
      () => click(host.querySelector<HTMLElement>('nav[aria-label="Console"] a')!),
    ]) {
      await click(button("Open navigation"));
      expect(isOpen()).toBe(true);
      expect(document.activeElement).toBe(button("Close navigation"));
      await close();
      expect(isOpen()).toBe(false);
      expect(document.activeElement).toBe(button("Open navigation"));
    }
  });
});
