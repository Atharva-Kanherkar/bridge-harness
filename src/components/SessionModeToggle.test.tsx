// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoModeToggle, AutoRunStatePill, SessionModeToggle, chatRunModeDescription, sessionModeDescription, type ChatRunMode } from "./SessionModeToggle";
import type { AutoRunState, WorkspaceSessionKind } from "../types";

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

function render(value: WorkspaceSessionKind, onChange = vi.fn(), disabled = false) {
  act(() => root.render(<SessionModeToggle value={value} onChange={onChange} disabled={disabled} describedBy="mode-hint" />));
  return onChange;
}
const radios = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];

describe("SessionModeToggle", () => {
  it("is a labelled radiogroup reflecting the value", () => {
    render("orchestrator");
    const group = container.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute("aria-label")).toBe("Chat mode");
    expect(group.getAttribute("aria-describedby")).toBe("mode-hint");
    expect(radios().map(radio => [radio.textContent, radio.getAttribute("aria-checked"), radio.tabIndex]))
      .toEqual([["Orchestrator", "true", 0], ["Direct", "false", -1]]);
    expect(radios()[1].dataset.tip).toBe(sessionModeDescription("direct"));
  });

  it("keeps its names for a screen reader when a narrow footer shows only the icons", () => {
    render("orchestrator");
    for (const radio of radios()) {
      expect(radio.querySelector("svg")).not.toBeNull();
      expect(radio.querySelector("span")!.className).toBe("@max-lg/new-chat-footer:sr-only");
    }
  });

  it("clicking an option selects it", () => {
    const onChange = render("orchestrator");
    act(() => radios()[1].click());
    expect(onChange).toHaveBeenCalledWith("direct");
  });

  it("arrow keys move the selection and wrap", () => {
    const onChange = render("direct");
    const key = (target: HTMLElement, name: string) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });
    key(radios()[1], "ArrowRight");
    expect(onChange).toHaveBeenLastCalledWith("orchestrator");
    key(radios()[1], "ArrowLeft");
    expect(onChange).toHaveBeenLastCalledWith("orchestrator");
  });

  it("arrow keys wrap from the first option to the last", () => {
    const onChange = render("orchestrator");
    act(() => { radios()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    expect(onChange).toHaveBeenLastCalledWith("direct");
  });

  it("disabled blocks changes", () => {
    const onChange = render("orchestrator", vi.fn(), true);
    expect(radios().every(radio => radio.disabled)).toBe(true);
    act(() => radios()[1].click());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("explains both modes", () => {
    expect(sessionModeDescription("orchestrator")).toContain("delegates to workers");
    expect(sessionModeDescription("direct")).toContain("no Bridge orchestration");
  });
});

describe("AutoModeToggle", () => {
  function renderAuto(value: ChatRunMode, onChange = vi.fn(), disabled = false) {
    act(() => root.render(<AutoModeToggle value={value} onChange={onChange} disabled={disabled} describedBy="auto-hint" />));
    return onChange;
  }

  it("renders a Normal | Auto radiogroup reflecting the selected mode", () => {
    renderAuto("normal");
    const group = container.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute("aria-label")).toBe("Run mode");
    expect(group.getAttribute("aria-describedby")).toBe("auto-hint");
    expect(radios().map(radio => [radio.textContent, radio.getAttribute("aria-checked"), radio.dataset.autoMode]))
      .toEqual([["Normal", "true", "normal"], ["Auto", "false", "auto"]]);
    expect(radios()[1].dataset.tip).toBe(chatRunModeDescription("auto"));
  });

  it("switches to Auto on click and wraps with arrow keys", () => {
    const onChange = renderAuto("normal");
    act(() => radios()[1].click());
    expect(onChange).toHaveBeenCalledWith("auto");
    act(() => { radios()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    expect(onChange).toHaveBeenLastCalledWith("auto");
  });

  it("locks selection when disabled (after first message)", () => {
    const onChange = renderAuto("auto", vi.fn(), true);
    expect(radios().every(radio => radio.disabled)).toBe(true);
    act(() => radios()[0].click());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("describes both run modes", () => {
    expect(chatRunModeDescription("normal")).toContain("Interactive");
    const autoDescription = chatRunModeDescription("auto");
    expect(autoDescription).toContain("worktree");
    expect(autoDescription).toContain("awake");
    expect(autoDescription).toContain("draft PR");
  });
});

describe("AutoRunStatePill", () => {
  const pill = () => container.querySelector<HTMLElement>("[data-auto-run-state]");

  it.each([
    ["planning", "Planning", "text-muted-foreground"],
    ["awaiting_plan_approval", "Awaiting approval", "text-info"],
    ["running", "Running", "text-info"],
    ["verifying", "Verifying", "text-info"],
    ["completed", "Completed", "text-success"],
    ["failed", "Failed", "text-destructive"],
    ["cancelled", "Cancelled", "text-muted-foreground"],
  ] as const)("shows %s as %s", (state, label, tone) => {
    act(() => root.render(<AutoRunStatePill state={state as AutoRunState} />));
    expect(pill()?.dataset.autoRunState).toBe(state);
    expect(pill()?.textContent).toBe(`Auto run: ${label}`);
    expect(pill()?.className).toContain(tone);
  });

  it("renders nothing without a known state", () => {
    for (const state of [null, undefined, "exploded", "toString"]) {
      act(() => root.render(<AutoRunStatePill state={state as AutoRunState | null | undefined} />));
      expect(container.innerHTML).toBe("");
    }
  });
});
