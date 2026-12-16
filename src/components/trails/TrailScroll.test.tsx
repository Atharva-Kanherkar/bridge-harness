// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MotionGlobalConfig } from "framer-motion";
import { TrailPage } from "./TrailPage";
import { TrailsList } from "./TrailsList";
import { riseDelay } from "./TrailParts";
import { mockListTrails, mockReadTrail, resetMockTrails } from "@/trailsMock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  MotionGlobalConfig.skipAnimations = true;
  resetMockTrails();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const scroller = () => host.querySelector<HTMLDivElement>('[data-slot="app-page-scroll"]')!;

/** jsdom has no layout: give the scroller a size and move it by hand. */
function scrollTo(top: number, { height = 600, content = 2400 } = {}) {
  const node = scroller();
  Object.defineProperty(node, "clientHeight", { configurable: true, value: height });
  Object.defineProperty(node, "scrollHeight", { configurable: true, value: content });
  act(() => {
    node.scrollTop = top;
    node.dispatchEvent(new Event("scroll"));
  });
}

function trailPage(trailId = "trail-archive", handlers: Record<string, unknown> = {}) {
  const props = {
    trail: mockReadTrail(trailId).trail, loading: false, onBack: vi.fn(), onContinue: vi.fn(), onOpenEvent: vi.fn(), onRemove: vi.fn(),
    onRename: vi.fn(async () => undefined), onArchive: vi.fn(), onRefresh: vi.fn(), onAdd: vi.fn(), ...handlers,
  };
  act(() => root.render(<TrailPage {...props} />));
  return props;
}

function list(onCreate = vi.fn(async () => undefined)) {
  act(() => root.render(
    <TrailsList trails={mockListTrails(true).trails} loading={false} workspaces={[]} showArchived={false} onToggleArchived={vi.fn()} onOpen={vi.fn()} onCreate={onCreate} />,
  ));
}

const toolbar = () => host.querySelector<HTMLElement>('[data-slot="app-toolbar"]')!;
const toolbarButton = (name: RegExp) => [...toolbar().querySelectorAll("button")].find(button => name.test(button.textContent || button.getAttribute("aria-label") || ""))!;

describe("Trails scrolling", () => {
  it("scrolls the list and the toolbar stays put above it", () => {
    list();
    expect(scroller().className).toMatch(/\boverflow-y-auto\b/);
    expect(scroller().className).toMatch(/\bmin-h-0\b/);
    expect(scroller().contains(toolbar())).toBe(false);
  });

  it("keeps the same scroller while a trail loads and once it has loaded", () => {
    trailPage();
    expect(scroller()).not.toBeNull();
    act(() => root.render(
      <TrailPage trail={null} summary={null} loading onBack={vi.fn()} onContinue={vi.fn()} onOpenEvent={vi.fn()} onRemove={vi.fn()} onRename={vi.fn(async () => undefined)} onArchive={vi.fn()} onRefresh={vi.fn()} onAdd={vi.fn()} />,
    ));
    expect(scroller()).not.toBeNull();
    expect(toolbar()).not.toBeNull();
  });

  it("goes back to the top when the page shows another trail", () => {
    trailPage("trail-archive");
    scrollTo(900);
    expect(scroller().scrollTop).toBe(900);
    const other = mockListTrails(true).trails.find(trail => trail.id !== "trail-archive")!;
    trailPage(other.id);
    expect(scroller().scrollTop).toBe(0);
  });
});

describe("the trail toolbar", () => {
  it("names the trail, leads back to the list, and continues it", () => {
    const props = trailPage();
    expect(toolbar().textContent).toContain(mockReadTrail("trail-archive").trail.summary.title);
    act(() => toolbarButton(/Continue/).click());
    expect(props.onContinue).toHaveBeenCalledTimes(1);
    act(() => toolbarButton(/All trails/).click());
    expect(props.onBack).toHaveBeenCalledTimes(1);
  });

  it("opens the new trail form from the list's toolbar", () => {
    list();
    act(() => toolbarButton(/New trail/).click());
    expect(host.querySelector("form[aria-label='New trail']")).not.toBeNull();
  });
});

describe("entrance motion", () => {
  it("cascades list rows and caps the delay", () => {
    list();
    const rows = [...host.querySelectorAll<HTMLLIElement>("li.trail-rise")];
    expect(rows.length).toBeGreaterThan(1);
    expect(rows[0].style.getPropertyValue("--trail-rise-delay")).toBe("0ms");
    expect(rows[1].style.getPropertyValue("--trail-rise-delay")).toBe("32ms");
    expect(riseDelay(12)).toEqual(riseDelay(40));
  });

  it("rises and reveals every timeline event in order across days", () => {
    trailPage();
    const events = [...host.querySelectorAll<HTMLLIElement>("li[data-event-kind]")];
    expect(events.length).toBeGreaterThan(1);
    const delays = events.map(event => {
      expect(event.classList.contains("trail-reveal")).toBe(true);
      const rise = event.querySelector<HTMLElement>(".trail-rise")!;
      return parseInt(rise.style.getPropertyValue("--trail-rise-delay"), 10);
    });
    expect(delays).toEqual([...delays].sort((a, b) => a - b));
    expect(new Set(delays.slice(0, 12)).size).toBe(Math.min(12, delays.length));
  });

  it("is switched off under reduced motion", () => {
    const css = readFileSync(join(process.cwd(), "src/index.css"), "utf8");
    expect(css).toMatch(/@supports \(animation-timeline: view\(\)\)\s*{\s*\.trail-reveal/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*{\s*\.trail-reveal { animation: none; }/);
  });
});
