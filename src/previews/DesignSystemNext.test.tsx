// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buttonVariants } from "@/components/ui/button";
import { nextButtonVariants } from "@/components/ui/button-next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { DesignSystemPreview } from "./DesignSystemPreview";

const VARIANTS = ["default", "outline", "secondary", "ghost", "destructive", "destructive-ghost", "link"] as const;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.documentElement.classList.remove("dark");
  delete document.documentElement.dataset.theme;
});

const show = (kit?: "next") => act(() => root.render(<TooltipProvider><DesignSystemPreview kit={kit} /></TooltipProvider>));
const drawn = () => [...host.querySelectorAll("button")].map(button => button.className);
const named = (label: string) => [...host.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === label);
const click = (label: string) => act(() => { named(label)!.click(); });

describe("the next design system gallery", () => {
  it("draws every button variant with the next recipe", () => {
    show("next");
    for (const variant of VARIANTS) for (const size of ["default", "compact"] as const) {
      expect(drawn(), `${variant} ${size}`).toContain(cn(nextButtonVariants({ variant, size })));
      expect(drawn(), `${variant} ${size}`).not.toContain(cn(buttonVariants({ variant, size })));
    }
  });

  it("marks the document only while the next kit is shown", () => {
    show("next");
    expect(document.documentElement.dataset.kit).toBe("next");
    click("Current");
    expect(document.documentElement.dataset.kit).toBeUndefined();
    expect(drawn()).toContain(cn(buttonVariants({ variant: "outline" })));
    click("Next");
    expect(document.documentElement.dataset.kit).toBe("next");
    act(() => root.render(null));
    expect(document.documentElement.dataset.kit).toBeUndefined();
  });

  it("shows a shortcut inside each button of the next gallery", () => {
    show("next");
    const example = host.querySelector('[data-example="Shortcuts in buttons"]')!;
    const buttons = [...example.querySelectorAll("button")];
    expect(buttons).toHaveLength(5);
    for (const button of buttons) expect(button.lastElementChild?.tagName).toBe("KBD");
    act(() => buttons[0].click());
    expect(example.querySelector('[role="status"]')?.textContent).toBe("Approved");
  });

  it("puts every part that can share a line in one row", () => {
    show("next");
    const parts = (row: string) => new Set([...host.querySelectorAll<HTMLElement>(`[data-together="${row}"] [data-slot]`)].map(node => node.dataset.slot));
    expect([...parts("control")]).toEqual(expect.arrayContaining(["input-group", "input-control", "select-trigger", "segmented", "tabs-list", "toggle", "button"]));
    expect([...parts("control-sm")]).toEqual(expect.arrayContaining(["input-control", "select-trigger", "toggle", "button", "block-action"]));
  });

  it("leaves the shipped gallery on the shipped parts", () => {
    show();
    expect(document.documentElement.dataset.kit).toBeUndefined();
    expect(named("Next")).toBeUndefined();
    expect(host.querySelector("[data-example]")).not.toBeNull();
    expect(host.querySelector('[data-example="Shortcuts in buttons"]')).toBeNull();
    expect(host.querySelector("[data-together]")).toBeNull();
    click("Foundations");
    expect(host.querySelector('[data-example="Corners by role"]')).toBeNull();
  });
});
