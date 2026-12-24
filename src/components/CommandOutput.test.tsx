// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CappedOutput, CommandPanel, TerminalBlock } from "./CommandOutput";
import type { CommandStep } from "../transcript/command";
import type { ToolCallDisplay } from "../transcript/toolCall";

// The app shell is select-none; tool output is content people copy, so it
// opts back in while the controls around it stay out of the selection.
const selectable = (el: Element) => el.closest(".select-none, .select-text")?.classList.contains("select-text") === true;

function mount(node: React.ReactElement): HTMLElement {
  const host = document.createElement("div");
  host.className = "select-none";
  host.innerHTML = renderToStaticMarkup(node);
  return host;
}

describe("command steps", () => {
  it("lay out by the width of the panel, not of the window", () => {
    const step = (text: string): CommandStep => ({ verb: "read", glyph: "terminal", doing: "Reading", done: "Read", target: text, effect: "read", notes: ["first 50 lines"], text });
    const call = { verb: "run", glyph: "terminal", doing: "Running", done: "Ran", command: "a && b", steps: [step("a"), step("b")] } as ToolCallDisplay;
    const list = mount(<CommandPanel call={call} live={false} />).querySelector("[data-command-steps]")!;
    expect(list.classList.contains("@container")).toBe(true);
    expect(list.innerHTML).not.toMatch(/[\s"](?:sm|md|lg):/);
  });
});

describe("tool output selection", () => {
  it("keeps captured output selectable, and its Show earlier control out of the selection", () => {
    const host = mount(<CappedOutput text={"x".repeat(7000)} />);
    expect(selectable(host.querySelector("pre")!)).toBe(true);
    const more = host.querySelector("button");
    expect(more?.textContent).toBe("Show earlier output");
    expect(selectable(more!)).toBe(false);
  });

  it("keeps a terminal block's command and output selectable, but not its prompt glyph", () => {
    const host = mount(<TerminalBlock command="bun run test" output="12 passed" />);
    const command = [...host.querySelectorAll("span")].find(el => el.textContent === "bun run test")!;
    expect(selectable(command)).toBe(true);
    expect(selectable(host.querySelector("pre")!)).toBe(true);
    const glyph = [...host.querySelectorAll("span")].find(el => el.textContent === "❯")!;
    expect(selectable(glyph)).toBe(false);
  });

  it("keeps a multi-view command panel's output selectable, and its view tabs out of the selection", () => {
    const call = { verb: "run", glyph: "terminal", doing: "Running", done: "Ran", command: "cat report.json", output: '{"passed": 12, "failed": 0}' } as ToolCallDisplay;
    const host = mount(<CommandPanel call={call} live={false} />);
    const tabs = [...host.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBeGreaterThan(1);
    for (const tab of tabs) expect(selectable(tab)).toBe(false);
    const panel = host.querySelector('[role="tabpanel"]')!;
    expect(panel.textContent).toContain("passed");
    expect(selectable(panel.querySelector("span, div, pre") ?? panel)).toBe(true);
  });
});
