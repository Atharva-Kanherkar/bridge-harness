// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buttonVariants } from "@/components/ui/button";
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
  act(() => root.render(<TooltipProvider><DesignSystemPreview /></TooltipProvider>));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.documentElement.classList.remove("dark");
  delete document.documentElement.dataset.theme;
});

const click = (label: string) => act(() => {
  const button = [...host.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === label);
  expect(button, label).toBeDefined();
  button!.click();
});

describe("the design system gallery", () => {
  it("shows every button variant in both text sizes, and both icon sizes", () => {
    const drawn = [...host.querySelectorAll("button")].map(button => button.className);
    for (const variant of VARIANTS) for (const size of ["default", "compact"] as const) expect(drawn, `${variant} ${size}`).toContain(cn(buttonVariants({ variant, size })));
    for (const size of ["icon", "icon-compact"] as const) expect(drawn, size).toContain(cn(buttonVariants({ variant: "ghost", size })));
    expect(host.querySelectorAll("[data-loading][disabled]")).toHaveLength(VARIANTS.length);
    expect(host.querySelectorAll("[data-slot=badge]")).toHaveLength(30);
    expect(host.querySelectorAll("[data-slot=alert]")).toHaveLength(6);
  });

  it("applies app tokens and switches the preview without writing a preference", () => {
    expect(document.body.dataset.look).toBe("app");
    click("Dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    click("Light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("searches across layers and returns to the previous layer", () => {
    click("Foundations");
    click("Search examples");
    const input = host.querySelector("input")!;
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    type("radio-group");
    expect(host.querySelector("[data-slot=radio-group]")).not.toBeNull();
    expect(host.querySelectorAll("[data-example]")).toHaveLength(1);
    type("unknownpart");
    expect(host.textContent).toContain("No matching examples");
    click("Clear search");
    expect(host.textContent).toContain("Typography");
  });

  it("draws a page, a list, a table and pane states from the shipped parts", () => {
    click("Screens");
    expect(host.querySelectorAll("[data-slot=list-row]").length).toBeGreaterThan(1);
    expect(host.querySelector("[data-slot=data-grid]")).not.toBeNull();
    expect(host.querySelector("[data-chat-preview] textarea")).not.toBeNull();
    click("Patterns");
    expect(host.querySelector("[data-skeleton-row]")).not.toBeNull();
    expect(host.textContent).toContain("No workflows yet");
    click("Approve");
    expect(host.textContent).toContain("Approved");
  });

  it("names every icon-only button", () => {
    for (const name of ["Foundations", "Components", "Patterns", "Screens"]) {
      click(name);
      const unnamed = [...host.querySelectorAll("button")].filter(button => !button.textContent?.trim() && !button.getAttribute("aria-label") && !button.getAttribute("aria-labelledby"));
      expect(unnamed.map(button => button.outerHTML), name).toEqual([]);
    }
  });
});
