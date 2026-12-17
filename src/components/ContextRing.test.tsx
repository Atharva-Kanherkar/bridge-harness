// @vitest-environment jsdom
// The composer's context ring: the selected session's window percent, its
// pressure tone, an honest empty state, and a click that opens the pane.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextRing } from "./ContextRing";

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
});

function render(percent: number | null | undefined, onOpen = vi.fn()) {
  act(() => root.render(<ContextRing percent={percent} model="Opus 5.5" onOpen={onOpen} />));
  return container.querySelector("button")!;
}

describe("ContextRing", () => {
  it("shows the percent and names it for assistive tech", () => {
    const button = render(38.4);
    expect(button.textContent).toBe("38%");
    expect(button.getAttribute("aria-label")).toBe("Context window: 38% used");
    expect(button.dataset.tip).toBe("38% of Opus 5.5's context window");
    expect(container.querySelectorAll("circle")).toHaveLength(2);
  });

  // A fixed reading width left an empty run after a short value like 7%.
  it("sizes the reading to its digits", () => {
    const reading = [...render(7).querySelectorAll("span")].find(span => span.textContent === "7%")!;
    expect(reading.className).not.toMatch(/(^|\s)min-w-/);
  });

  it("draws no fill and no zero when there is no reading", () => {
    for (const value of [null, undefined]) {
      const button = render(value);
      expect(button.textContent).toBe("–");
      expect(button.getAttribute("aria-label")).toBe("Context window: no reading yet");
      expect(button.dataset.tip).toBe("No context reading yet");
      expect(container.querySelectorAll("circle")).toHaveLength(1);
    }
  });

  it("uses the pressure thresholds for its tone", () => {
    const tone = (percent: number) => render(percent).querySelector("span")!.className;
    expect(tone(74)).toContain("text-foreground");
    expect(tone(75)).toContain("text-warning");
    expect(tone(89)).toContain("text-warning");
    expect(tone(90)).toContain("text-destructive");
  });

  // Contract: testing/fix-composer-zoom-overlap-1565.md §Labels collapse in tiers.
  it("leaves only the gauge in a narrow composer, with the percent still in its name", () => {
    const ring = render(42);
    const reading = [...ring.querySelectorAll("span")].find(span => span.textContent === "42%")!;
    expect(reading.className.split(/\s+/)).toContain("@max-md/composer:hidden");
    expect(ring.getAttribute("aria-label")).toBe("Context window: 42% used");
  });

  it("opens the pane when clicked", () => {
    const onOpen = vi.fn();
    const button = render(12, onOpen);
    act(() => button.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
