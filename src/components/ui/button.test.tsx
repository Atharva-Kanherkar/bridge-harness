// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Button, buttonVariants, type ButtonProps } from "./button";

const STANDARD_VARIANTS = ["default", "outline", "secondary", "ghost", "destructive", "destructive-ghost", "link"] as const;
const STANDARD_SIZES = ["default", "compact", "icon", "icon-compact", "inline"] as const;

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
const classes = (props: ButtonProps) => {
  draw(<Button {...props}>Go</Button>);
  return new Set(host.querySelector("button")!.className.split(" "));
};

describe("the button standard", () => {
  it("is 29px tall with 4px corners, a 13px medium label and a 14px icon", () => {
    const standard = classes({});
    for (const name of ["h-control", "rounded-control", "text-ui", "font-medium", "gap-2", "px-3", "[&_svg:not([class*='size-'])]:size-3.5"]) expect(standard, name).toContain(name);
    // The names above are only as good as the tokens behind them.
    const css = readFileSync(join(__dirname, "../../index.css"), "utf8");
    expect(css).toMatch(/--spacing-control:\s*29px/);
    expect(css).toMatch(/--spacing-control-sm:\s*24px/);
    expect(css).toMatch(/--radius-control:\s*4px/);
    expect(css).toMatch(/--text-ui:\s*0\.8125rem/);
  });

  it("steps down once, to 24px, and gives an icon its own width", () => {
    expect(classes({ size: "compact" })).toContain("h-control-sm");
    expect(classes({ size: "icon", "aria-label": "Settings" })).toContain("w-8");
    expect(classes({ size: "icon-compact", "aria-label": "Copy" })).toContain("size-control-sm");
  });

  it("has no pill, whatever the variant or size", () => {
    for (const variant of STANDARD_VARIANTS) for (const size of STANDARD_SIZES) expect(buttonVariants({ variant, size }), `${variant} ${size}`).not.toMatch(/rounded-(?:full|xl|2xl|chip)/);
  });

  it("is the vocabulary the lint rule enforces", () => {
    const plugin = readFileSync(join(__dirname, "../../../scripts/oxlint-plugin-bridge/index.js"), "utf8");
    const list = (name: string) => JSON.parse(plugin.match(new RegExp(`const ${name} = (\\[[^\\]]+\\])`))![1]);
    expect(list("BUTTON_VARIANTS")).toEqual([...STANDARD_VARIANTS]);
    expect(list("BUTTON_SIZES")).toEqual([...STANDARD_SIZES]);
  });
});

describe("a button's behaviour", () => {
  it("is named by its hint when it only shows an icon", () => {
    draw(<Button size="icon" tooltip="Settings"><svg /></Button>);
    expect(host.querySelector("button")?.getAttribute("aria-label")).toBe("Settings");
  });

  it("keeps its label and cannot be pressed twice while it works", () => {
    draw(<Button loading>Save</Button>);
    const button = host.querySelector("button")!;
    expect(button.textContent).toBe("Save");
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
  });

  it("draws a link as a link", () => {
    // oxlint-disable-next-line jsx-a11y/anchor-has-content -- Button supplies the content
    draw(<Button variant="outline" render={<a href="https://example.com" />}>Docs</Button>);
    const link = host.querySelector("a")!;
    expect(link.textContent).toBe("Docs");
    expect(link.className).toContain("h-control");
    expect(link.hasAttribute("type")).toBe(false);
  });
});
