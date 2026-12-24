// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button, buttonVariants, standardButton, type ButtonProps } from "./button";
import { chatButtonVariants } from "./button-chat";
import { LookProvider } from "./look";
import { MenuItem, MenuPanel, useMenuPanel } from "./menu-panel";

const STANDARD_VARIANTS = ["default", "outline", "secondary", "ghost", "destructive", "destructive-ghost", "link"] as const;
const STANDARD_SIZES = ["default", "compact", "icon", "icon-compact", "inline"] as const;
const CHAT_VARIANTS = ["default", "destructive", "destructive-outline", "destructive-quiet", "destructive-ghost", "ghost", "quiet", "chip", "tab", "dashed", "text", "link", "outline", "inherit", "secondary"] as const;
const CHAT_SIZES = ["default", "icon", "icon-lg", "icon-sm", "icon-xl", "2xs", "icon-3xs", "icon-2xs", "inline", "icon-xs", "lg", "sm", "xl", "xs"] as const;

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
const classes = (props: ButtonProps, look: "app" | "chat" = "app") => {
  draw(<LookProvider look={look}><Button {...props}>Go</Button></LookProvider>);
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
    expect(classes({ shape: "round" })).not.toContain("rounded-full");
  });

  it("is the vocabulary the lint rule enforces", () => {
    const plugin = readFileSync(join(__dirname, "../../../scripts/oxlint-plugin-bridge/index.js"), "utf8");
    const list = (name: string) => JSON.parse(plugin.match(new RegExp(`const ${name} = (\\[[^\\]]+\\])`))![1]);
    expect(list("BUTTON_VARIANTS")).toEqual([...STANDARD_VARIANTS]);
    expect(list("BUTTON_SIZES")).toEqual([...STANDARD_SIZES]);
  });

  it("resolves every name chat uses to a standard button on an app screen", () => {
    for (const variant of CHAT_VARIANTS) for (const size of CHAT_SIZES) {
      const resolved = standardButton(variant, size);
      expect(STANDARD_VARIANTS, `${variant} ${size}`).toContain(resolved.variant);
      expect(STANDARD_SIZES, `${variant} ${size}`).toContain(resolved.size);
    }
    expect(classes({ variant: "quiet", size: "xs" })).toEqual(classes({ variant: "ghost" }));
    expect(classes({ variant: "chip", size: "2xs" })).toEqual(classes({ variant: "outline", size: "compact" }));
  });
});

describe("chat's buttons", () => {
  it("are the ones chat had before the standard, for every variant, size and shape", () => {
    // A digest of all 420 class strings, taken from the table as it was before
    // the standard. A new value here means the chat screen looks different.
    const all = CHAT_VARIANTS.flatMap(variant => CHAT_SIZES.flatMap(size => (["default", "round"] as const).map(shape => chatButtonVariants({ variant, size, shape }))));
    expect(all).toHaveLength(420);
    expect(createHash("sha256").update(all.join("\n")).digest("hex")).toBe("fe114e5941d76e4ca9faff5e66a7f295d906e6f91ceac74a3bafcc712a966b7e");
  });

  it("come from the look around them, and give the standard's small sizes a match", () => {
    expect(classes({ variant: "quiet", size: "xs" }, "chat")).toContain("h-7");
    expect(classes({ size: "compact" }, "chat")).toEqual(classes({ size: "2xs" }, "chat"));
    expect(classes({ size: "icon-compact", "aria-label": "Copy" }, "chat")).toEqual(classes({ size: "icon-2xs", "aria-label": "Copy" }, "chat"));
  });

  it("follow a menu out to the body: the look is the opener's, not where it lands", () => {
    function Menu({ name }: { name: string }) {
      const menu = useMenuPanel<HTMLButtonElement>({ width: 200, height: 80 });
      return <><Button ref={menu.triggerRef} onClick={menu.toggle}>{name}</Button><MenuPanel controller={menu} label={name}><MenuItem label="Item" onClick={() => {}} /><Button>Inside</Button></MenuPanel></>;
    }
    draw(<><LookProvider look="chat"><Menu name="Chat menu" /></LookProvider><LookProvider look="app"><Menu name="App menu" /></LookProvider></>);
    const inside = (name: string) => {
      act(() => { [...host.querySelectorAll("button")].find(button => button.textContent === name)!.click(); });
      const panel = document.querySelector<HTMLElement>(`[role="menu"][aria-label="${name}"]`)!;
      expect(host.contains(panel)).toBe(false);
      return [...panel.querySelectorAll("button")].find(button => button.textContent === "Inside")!.className;
    };
    expect(inside("Chat menu")).toContain("sm:h-8");
    expect(inside("App menu")).toContain("h-control");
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

  it("stays disabled for real when it has no hint to show", () => {
    draw(<><Button disabled>Plain</Button><Button disabled tooltip={undefined}>Empty hint</Button></>);
    for (const button of host.querySelectorAll("button")) {
      expect(button.disabled).toBe(true);
      expect(button.hasAttribute("aria-disabled")).toBe(false);
    }
  });

  it("can be hovered and focused for its hint while disabled, and never acts", () => {
    const pressed = vi.fn();
    const submitted = vi.fn((event: Event) => event.preventDefault());
    draw(<form><input aria-label="Field" /><Button type="submit" disabled tooltip="Sign in first" onClick={pressed} onPointerDown={pressed} onMouseDown={pressed} onKeyDown={pressed} onKeyUp={pressed}>Send</Button></form>);
    host.querySelector("form")!.addEventListener("submit", submitted);
    const button = host.querySelector("button")!;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.dataset.tip).toBe("Sign in first");
    act(() => button.focus());
    expect(document.activeElement).toBe(button);
    act(() => {
      button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
      button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      button.click();
    });
    for (const key of ["Enter", " "]) {
      const down = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => { button.dispatchEvent(down); });
      expect(down.defaultPrevented, `keydown ${key}`).toBe(true);
    }
    const up = new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true });
    act(() => { button.dispatchEvent(up); });
    expect(up.defaultPrevented).toBe(true);
    // Tab must still leave it.
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => { button.dispatchEvent(tab); });
    expect(tab.defaultPrevented).toBe(false);
    expect(pressed).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
    // Still the form's submit button: without one, Enter in the field would send the form.
    expect(button.type).toBe("submit");
  });

  it("acts again, as the same element, once it is enabled", () => {
    const pressed = vi.fn();
    draw(<Button disabled tooltip="Sign in first" onClick={pressed}>Send</Button>);
    const button = host.querySelector("button")!;
    draw(<Button tooltip="Send it" onClick={pressed}>Send</Button>);
    expect(host.querySelector("button")).toBe(button);
    expect(button.hasAttribute("aria-disabled")).toBe(false);
    act(() => button.click());
    expect(pressed).toHaveBeenCalledTimes(1);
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
