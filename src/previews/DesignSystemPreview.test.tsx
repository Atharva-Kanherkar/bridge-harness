// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buttonVariants } from "@/components/ui/button";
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
  act(() => root.render(<DesignSystemPreview />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const tab = (name: string) => act(() => { [...host.querySelectorAll<HTMLElement>("[role='tab']")].find(node => node.textContent === name)!.click(); });

describe("the design system gallery", () => {
  it("shows every button variant in both text sizes, and both icon sizes", () => {
    const drawn = [...host.querySelectorAll("button")].map(button => button.className);
    for (const variant of VARIANTS) for (const size of ["default", "compact"] as const) expect(drawn, `${variant} ${size}`).toContain(cn(buttonVariants({ variant, size })));
    for (const size of ["icon", "icon-compact"] as const) expect(drawn, size).toContain(cn(buttonVariants({ variant: "ghost", size })));
  });

  it("draws a page and every state from the shipped parts", () => {
    tab("A page");
    expect(host.querySelectorAll("[data-slot='list-row']").length).toBeGreaterThan(1);
    expect(host.querySelector("[data-slot='data-grid']")).not.toBeNull();
    tab("States");
    expect(host.querySelector("[data-slot='alert']")).not.toBeNull();
    expect(host.textContent).toContain("No workflows yet");
  });

  it("names every icon-only button", () => {
    for (const name of ["Parts", "A page", "States"]) {
      tab(name);
      const unnamed = [...host.querySelectorAll("button")].filter(button => !button.textContent?.trim() && !button.getAttribute("aria-label") && !button.getAttribute("aria-labelledby"));
      expect(unnamed.map(button => button.outerHTML), name).toEqual([]);
    }
  });
});
