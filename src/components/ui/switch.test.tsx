// @vitest-environment jsdom
// The graphite switch: squared, an outline when off, ink (light) or graphite
// (dark) when on, and one look for chat and the apps.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LookProvider } from "./look";
import { Switch, SwitchTrack } from "./switch";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const draw = (node: ReactNode) => { act(() => root.render(node)); };
const tokens = (el: Element | null) => new Set((el?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean));
const control = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
const thumb = () => host.querySelector('[data-slot="switch-thumb"]');

describe("Switch", () => {
  it("draws off as an outline with a dim knob on the left", () => {
    draw(<Switch aria-label="Notify" checked={false} onCheckedChange={() => {}} />);
    const track = tokens(control());
    expect(control().getAttribute("aria-checked")).toBe("false");
    expect(track.has("border")).toBe(true);
    expect(track.has("border-foreground/26")).toBe(true);
    expect(track.has("bg-transparent")).toBe(true);
    expect([...track].some(c => /^(dark:)?bg-foreground/.test(c))).toBe(false);
    const knob = tokens(thumb());
    expect(knob.has("bg-foreground/42")).toBe(true);
    expect(knob.has("translate-x-3.5")).toBe(false);
  });

  it("draws on as ink in light and graphite in dark, never a white track", () => {
    draw(<Switch aria-label="Notify" checked onCheckedChange={() => {}} />);
    const track = tokens(control());
    expect(control().getAttribute("aria-checked")).toBe("true");
    expect(track.has("bg-foreground")).toBe(true);
    expect(track.has("border-foreground")).toBe(true);
    expect(track.has("dark:bg-foreground/22")).toBe(true);
    expect(track.has("dark:border-foreground/30")).toBe(true);
    const knob = tokens(thumb());
    expect(knob.has("translate-x-3.5")).toBe(true);
    expect(knob.has("bg-background")).toBe(true);
    expect(knob.has("dark:bg-foreground")).toBe(true);
  });

  it("is squared like every other control", () => {
    for (const checked of [false, true]) {
      draw(<Switch aria-label="Notify" checked={checked} onCheckedChange={() => {}} />);
      const track = tokens(control());
      const knob = tokens(thumb());
      expect(track.has("rounded-app")).toBe(true);
      expect(knob.has("rounded-[calc(var(--radius-app)*0.625)]")).toBe(true);
      expect(track.has("rounded-full")).toBe(false);
      expect(knob.has("rounded-full")).toBe(false);
      expect(track.has("h-5")).toBe(true);
      expect(track.has("w-[34px]")).toBe(true);
      expect(knob.has("size-3.5")).toBe(true);
    }
  });

  it("asks for the other value on click and stays put when disabled", async () => {
    const change = vi.fn();
    draw(<Switch aria-label="Notify" checked={false} onCheckedChange={change} />);
    await act(async () => control().click());
    expect(change).toHaveBeenCalledWith(true);

    change.mockClear();
    draw(<Switch aria-label="Notify" checked onCheckedChange={change} />);
    await act(async () => control().click());
    expect(change).toHaveBeenCalledWith(false);

    change.mockClear();
    draw(<Switch aria-label="Notify" checked onCheckedChange={change} disabled />);
    await act(async () => control().click());
    expect(change).not.toHaveBeenCalled();
    expect(tokens(control()).has("disabled:opacity-40")).toBe(true);
  });

  it("passes its props through and keeps the focus ring and reduced motion", () => {
    draw(<Switch aria-labelledby="lbl" data-row="x" checked onCheckedChange={() => {}} />);
    expect(control().getAttribute("aria-labelledby")).toBe("lbl");
    expect(control().dataset.row).toBe("x");
    expect(control().type).toBe("button");
    expect(tokens(control()).has("focus-visible:ring-2")).toBe(true);
    expect(tokens(control()).has("motion-reduce:transition-none")).toBe(true);
    expect(tokens(thumb()).has("motion-reduce:transition-none")).toBe(true);
  });

  it("draws the same switch inside chat as in the apps", () => {
    for (const checked of [false, true]) {
      draw(<LookProvider look="app"><Switch aria-label="Notify" checked={checked} onCheckedChange={() => {}} /></LookProvider>);
      const app = host.innerHTML;
      draw(<LookProvider look="chat"><Switch aria-label="Notify" checked={checked} onCheckedChange={() => {}} /></LookProvider>);
      expect(host.innerHTML).toBe(app);
    }
  });
});

describe("SwitchTrack", () => {
  it("is the switch's own picture, hidden from assistive tech", () => {
    for (const checked of [false, true]) {
      draw(<Switch aria-label="Notify" checked={checked} onCheckedChange={() => {}} />);
      const switchKnob = thumb()!.getAttribute("class");
      const switchTrack = tokens(control());

      draw(<SwitchTrack checked={checked} />);
      const track = host.querySelector('[data-slot="switch-track"]')!;
      expect(track.getAttribute("aria-hidden")).toBe("true");
      expect(track.getAttribute("role")).toBeNull();
      expect(track.getAttribute("data-state")).toBe(checked ? "on" : "off");
      expect(thumb()!.getAttribute("class")).toBe(switchKnob);
      for (const c of tokens(track)) expect(switchTrack.has(c)).toBe(true);
    }
  });

  it("dims while its row saves", () => {
    draw(<SwitchTrack checked />);
    expect(tokens(host.querySelector('[data-slot="switch-track"]')).has("opacity-60")).toBe(false);
    draw(<SwitchTrack checked busy />);
    expect(tokens(host.querySelector('[data-slot="switch-track"]')).has("opacity-60")).toBe(true);
  });
});
