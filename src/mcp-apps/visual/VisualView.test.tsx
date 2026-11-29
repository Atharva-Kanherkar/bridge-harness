// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import specs from "../../../testing/fixtures/visualize/specs.json";
import type { VisualSpec } from "../spec";
import { CHART_KEYS_HINT } from "./charts";
import { VisualView } from "./VisualView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Fixture {
  name: string;
  spec: VisualSpec;
  valid: boolean;
}

const goldens = (specs as Fixture[]).filter(fixture => fixture.valid);
const byName = (name: string) => goldens.find(fixture => fixture.name.startsWith(name))!.spec;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function draw(spec: VisualSpec, actions = {}) {
  act(() => root.render(<VisualView spec={spec} actions={actions} />));
}

describe("VisualView", () => {
  it.each(goldens.map(fixture => [fixture.name, fixture.spec] as const))("each_golden_renders_without_throwing: %s", (_, spec) => {
    draw(spec);
    for (const block of spec.blocks) {
      expect(container.querySelector(`[data-visual-block="${block.family}/${block.form}"]`), `${block.family}/${block.form}`).not.toBeNull();
    }
  });

  it("strings_render_as_text", () => {
    draw(byName("markup in strings"));
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(container.innerHTML).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("estimate_values_are_marked", () => {
    draw(byName("line · solar"));
    // The 2025 row is an estimate: drawn hollow and labelled.
    const hollow = [...container.querySelectorAll("circle")].filter(circle => circle.getAttribute("fill") === "var(--card)");
    expect(hollow.length).toBeGreaterThan(0);
    expect(container.textContent).toContain("est.");
    expect(container.querySelector("path[stroke-dasharray]")).not.toBeNull();
  });

  it("colors_resolve_to_tokens_not_hex", () => {
    for (const fixture of goldens) {
      draw(fixture.spec);
      const markup = container.innerHTML;
      expect(markup, fixture.name).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
    draw(byName("stacked-bar"));
    const fills = new Set([...container.querySelectorAll("rect")].map(rect => rect.getAttribute("fill")));
    expect(fills).toContain("var(--chart-claude)");
    expect(fills).toContain("var(--chart-codex)");
  });

  it("findings_render_numbered_citations_matching_sources", () => {
    const spec = byName("line · solar");
    draw(spec);
    const findings = container.querySelector('[data-visual-block="document/findings"]')!;
    const first = findings.querySelector("li")!;
    // iea and irena are sources 1 and 2.
    expect([...first.querySelectorAll("span")].map(span => span.textContent)).toEqual(expect.arrayContaining(["1", "2"]));
    const sources = container.querySelector('[aria-label="Sources"]')!;
    expect(sources.textContent).toContain("iea.org");
    expect(sources.textContent).toContain("Estimate");
  });

  it("a follow-up chip asks, and a web source opens", () => {
    const ask = vi.fn();
    const open = vi.fn();
    draw(byName("stacked-bar"), { ask, open });
    const chip = [...container.querySelectorAll("button")].find(button => button.textContent === "Split Sep 30 by model")!;
    act(() => chip.click());
    expect(ask).toHaveBeenCalledWith("Split Sep 30 by model");
    draw(byName("line · solar"), { ask, open });
    const link = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("iea.org"))!;
    act(() => link.click());
    expect(open).toHaveBeenCalledWith("https://www.iea.org/reports/renewables-2024");
  });

  it("the title shows only when the host does not draw it", () => {
    const spec = byName("bar");
    draw(spec);
    expect(container.querySelector("h2")?.textContent).toBe(spec.title);
    act(() => root.render(<VisualView spec={spec} showTitle={false} />));
    expect(container.querySelector("h2")).toBeNull();
  });
});

describe("chart values without a pointer", () => {
  const block = (form: string) => container.querySelector(`[data-visual-block="chart/${form}"]`)!;
  const stop = (form: string) => block(form).querySelector<SVGSVGElement>('svg[tabindex="0"]')!;
  const spoken = (form: string) => block(form).querySelector("[data-chart-announcement]")!.textContent ?? "";
  const press = (form: string, ...keys: string[]) => {
    for (const key of keys) act(() => { stop(form).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  };

  it("every chart is one tab stop with a name and a description of the keys", () => {
    for (const fixture of goldens.filter(item => item.spec.blocks.some(entry => entry.family === "chart"))) {
      draw(fixture.spec);
      for (const entry of fixture.spec.blocks.filter(item => item.family === "chart")) {
        const section = block(entry.form);
        const stops = section.querySelectorAll('[tabindex="0"]');
        expect(stops.length, fixture.name).toBe(1);
        const svg = stops[0];
        expect(svg.getAttribute("aria-label"), fixture.name).toBeTruthy();
        expect(document.getElementById(svg.getAttribute("aria-describedby")!)?.textContent, fixture.name).toBe(CHART_KEYS_HINT);
        expect(section.querySelector('[aria-live="polite"]'), fixture.name).not.toBeNull();
      }
    }
  });

  it("stacked-bar: arrow keys read each day's series values and total", () => {
    draw(byName("stacked-bar"));
    expect(spoken("stacked-bar")).toBe("");
    press("stacked-bar", "ArrowRight");
    expect(spoken("stacked-bar")).toBe("Sep 25: Claude $0.12, Codex $0.07, OpenCode $0.02. Total $0.21.");
    const tooltip = block("stacked-bar").querySelector("[data-chart-tooltip]")!;
    expect(tooltip.textContent, "the same entry hover shows").toContain("Sep 25");
    expect(tooltip.getAttribute("aria-hidden"), "read once, by the live region").toBe("true");
    press("stacked-bar", "ArrowRight");
    expect(spoken("stacked-bar")).toMatch(/^Sep 26: /);
    press("stacked-bar", "ArrowLeft", "ArrowLeft");
    expect(spoken("stacked-bar"), "the first day is the floor").toMatch(/^Sep 25: /);
    press("stacked-bar", "End");
    expect(spoken("stacked-bar")).toMatch(/^Oct 1: /);
    press("stacked-bar", "Home");
    expect(spoken("stacked-bar")).toMatch(/^Sep 25: /);
  });

  it("line: arrow keys move the highlight point by point and mark estimates", () => {
    draw(byName("line · solar"));
    press("line", "ArrowRight");
    const first = spoken("line");
    expect(first).toMatch(/^\S.*: .+\.$/);
    press("line", "End");
    expect(spoken("line"), "the last point is the estimate").toContain("(estimate)");
    expect(block("line").querySelector("circle[r='5']"), "the hovered point grows, as under a pointer").not.toBeNull();
  });

  it("scatter: arrow keys read each point's x and y, left to right", () => {
    draw(byName("scatter"));
    press("scatter", "ArrowRight");
    const first = spoken("scatter");
    press("scatter", "ArrowRight");
    const second = spoken("scatter");
    expect(first).not.toBe(second);
    const numbers = (text: string) => (text.match(/-?[\d,.]+/g) ?? []).map(value => Number(value.replace(/,/g, "")));
    expect(numbers(first).length).toBeGreaterThanOrEqual(2);
    expect(numbers(first)[0], "x grows as the keys move right").toBeLessThanOrEqual(numbers(second)[0]);
  });

  it("heatmap: arrow keys move across columns and between rows", () => {
    draw(byName("heatmap"));
    press("heatmap", "ArrowRight");
    const origin = spoken("heatmap");
    press("heatmap", "ArrowRight");
    const right = spoken("heatmap");
    press("heatmap", "ArrowDown");
    const down = spoken("heatmap");
    expect(new Set([origin, right, down]).size, "three different cells").toBe(3);
    const [rowOf, columnOf] = [(text: string) => text.split(" · ")[0], (text: string) => text.split(" · ")[1].split(":")[0]];
    expect(rowOf(right)).toBe(rowOf(origin));
    expect(columnOf(down)).toBe(columnOf(right));
  });

  it("horizontal bars, proportion and funnel: arrow keys read each entry", () => {
    const bar = byName("bar · spend");
    const chart = bar.blocks[0] as Extract<VisualSpec["blocks"][number], { family: "chart" }>;
    const flipped = { ...bar, blocks: [{ ...chart, vegaLite: { ...chart.vegaLite, encoding: { x: { field: "usd", type: "quantitative", axis: { format: "$.2f" } }, y: { field: "harness", type: "nominal" } } } }] } as VisualSpec;
    draw(flipped);
    press("bar", "ArrowDown");
    expect(spoken("bar")).toBe("Claude: usd $1.96.");
    draw(byName("proportion · cost share"));
    press("proportion", "ArrowRight");
    expect(spoken("proportion")).toMatch(/^.+: .+, \d+\.\d%\.$/);
    draw(byName("funnel"));
    press("funnel", "ArrowDown");
    expect(spoken("funnel")).toMatch(/the first step\.$/);
    press("funnel", "ArrowDown");
    expect(spoken("funnel")).toMatch(/% of start/);
  });

  it("Escape and leaving the chart clear the highlight", () => {
    draw(byName("stacked-bar"));
    press("stacked-bar", "ArrowRight");
    expect(spoken("stacked-bar")).not.toBe("");
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { stop("stacked-bar").dispatchEvent(escape); });
    expect(spoken("stacked-bar")).toBe("");
    expect(escape.defaultPrevented, "a highlight takes the Escape").toBe(true);
    const idle = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { stop("stacked-bar").dispatchEvent(idle); });
    expect(idle.defaultPrevented, "with nothing highlighted Escape is left alone").toBe(false);
    press("stacked-bar", "ArrowRight");
    act(() => { stop("stacked-bar").dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(spoken("stacked-bar")).toBe("");
  });
});
