// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatOptionsControl } from "./ChatOptionsControl";
import type { ResolvedChatSettings } from "../protocol/generated/protocol";

const settings = { activeTurnInput: "queue", projectId: "p1", sources: { model: "application", access: "project" } } as unknown as ResolvedChatSettings;

function mount(props: Partial<Parameters<typeof ChatOptionsControl>[0]> = {}) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<ChatOptionsControl settings={settings} onInputChange={vi.fn()} onContinue={vi.fn()} onOpenDefaults={vi.fn()} {...props} />);
  return host;
}

describe("ChatOptionsControl", () => {
  it("offers both running modes inside the panel and marks the active one", () => {
    const group = mount().querySelector('[aria-label="Chat input while running"]')!;
    const items = [...group.querySelectorAll("button")];
    expect(items.map(item => item.textContent)).toEqual(["Steer", "Queue"]);
    expect(items.map(item => item.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  });

  it("lays the actions out as full-width, left-aligned rows", () => {
    const actions = [...mount().querySelectorAll("button")].filter(button => !button.closest('[role="group"]'));
    expect(actions.map(button => button.textContent)).toEqual([
      "Change agent or mode in a continuation…",
      "Save as this project's defaults",
      "Save as application defaults",
      "Edit new chat defaults…",
    ]);
    for (const button of actions) {
      expect(button.className).toContain("w-full");
      expect(button.className).toContain("text-left");
    }
  });

  it("shows where the model and access came from on separate lines", () => {
    const list = mount().querySelector("dl")!;
    expect([...list.querySelectorAll("dt")].map(term => term.textContent)).toEqual(["Model", "Access"]);
    expect(list.querySelectorAll("dd")).toHaveLength(2);
  });

  describe("popover positioning", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
      (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      vi.restoreAllMocks();
    });

    it("clamps horizontally and flips downward when near the left and top edges", async () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        top: 60, bottom: 92, left: 40, right: 72, width: 32, height: 32, x: 40, y: 60, toJSON: () => ({}),
      } as DOMRect);
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
      await act(async () => root.render(<ChatOptionsControl settings={settings} onInputChange={vi.fn()} onContinue={vi.fn()} onOpenDefaults={vi.fn()} />));
      const details = container.querySelector("details")!;
      await act(async () => {
        details.open = true;
        details.dispatchEvent(new Event("toggle"));
      });
      const panel = details.querySelector<HTMLElement>(".u-glass-popover")!;
      // Panel width 320, trigger right 72 -> unclamped left -248, clamped to margin 8 -> offset 8 - 40 = -32.
      expect(panel.style.left).toBe("-32px");
      expect(panel.className).toContain("top-full");
      // Escape closes the popover.
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
      expect(details.open).toBe(false);
    });
  });
});
