// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { caretBox, ComposerField, ComposerFrame } from "./composer";
import type { CaretPreference } from "@/protocol/generated/protocol";
import { CARET_EVENT, CARET_STORAGE_KEY } from "@/caretSettings";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  act(() => {
    root = createRoot(container);
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ComposerFrame", () => {
  it("anchors popovers to the exact composer frame width and insets footer and status slots", () => {
    act(() => {
      root.render(
        <ComposerFrame
          layout="dock"
          popover={<div role="listbox">Commands</div>}
          footer={<div>Context strip</div>}
          status={<div>Error banner</div>}
        >
          <div>Body</div>
        </ComposerFrame>,
      );
    });

    const frame = container.querySelector<HTMLElement>("[data-composer-frame]")!;
    const popover = frame.querySelector<HTMLElement>("[data-composer-popover]")!;
    expect(popover).not.toBeNull();
    expect(popover.className).toContain("inset-x-0");
    expect(popover.className).toContain("bottom-full");

    const form = frame.querySelector("form")!;
    expect(form.className).toContain("rounded-composer");
    expect(form.className).toContain("@container/composer");

    const body = form.querySelector<HTMLElement>("[data-composer-body]")!;
    expect(body.className).toContain("px-3.5");
    expect(body.className).toContain("py-2.5");

    const footer = container.querySelector<HTMLElement>("[data-composer-footer]")!;
    expect(footer.className).toContain("px-1");
    expect(footer.textContent).toBe("Context strip");

    const status = container.querySelector<HTMLElement>("[data-composer-status]")!;
    expect(status.className).toContain("px-1");
    expect(status.textContent).toBe("Error banner");
  });

  describe("the popover's room", () => {
    const place = (frameTop: number, paneTop: number, paneBottom: number) => {
      container.style.overflowY = "auto";
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        return this === container ? new DOMRect(0, paneTop, 600, paneBottom - paneTop) : new DOMRect(0, frameTop, 600, 100);
      });
      act(() => root.render(<ComposerFrame popover={<div role="listbox">Commands</div>}><div>Body</div></ComposerFrame>));
      return container.querySelector<HTMLElement>("[data-composer-popover]")!;
    };
    beforeEach(() => { Object.defineProperty(window, "innerHeight", { configurable: true, value: 1000 }); });
    afterEach(() => { vi.restoreAllMocks(); });

    it("is as tall as the space above the composer inside its scrolling pane", () => {
      const popover = place(350, 50, 900);
      expect(popover.className).toContain("bottom-full");
      expect(popover.style.maxHeight).toBe("284px");
    });

    it("opens downward when the composer sits near the top of its pane", () => {
      const popover = place(120, 50, 500);
      expect(popover.className).toContain("top-full");
      expect(popover.className).not.toContain("bottom-full");
      expect(popover.style.maxHeight).toBe("264px");
    });

    it("never grows past its own limit, and measures again when the window does", () => {
      const popover = place(800, 0, 1000);
      expect(popover.style.maxHeight).toBe("420px");
      vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(0, 300, 600, 100));
      act(() => { window.dispatchEvent(new Event("resize")); });
      // The pane now reports the same box as the frame, so nothing is above or below it.
      expect(popover.style.maxHeight).toBe("0px");
    });
  });

  it("drops the outer page gutter when flush is set", () => {
    act(() => {
      root.render(
        <ComposerFrame layout="dock" flush>
          <div>Body</div>
        </ComposerFrame>,
      );
    });
    const outer = container.querySelector<HTMLElement>('[data-slot="composer-frame"]')!;
    expect(outer.className).not.toContain("max-w-conversation-frame");
    expect(outer.className).not.toContain("sm:px-8");
  });
});

describe("ComposerField", () => {
  it("sizes the placeholder at text-ui and keeps the empty mirror on text-ui so height matches", () => {
    act(() => {
      root.render(
        <ComposerField
          value=""
          placeholder="Message Bridge…"
          onChange={() => {}}
          aria-label="Message Bridge"
        />,
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const mirror = container.querySelector<HTMLElement>("[data-composer-mirror]")!;
    expect(textarea.className).toContain("text-message");
    expect(textarea.className).toContain("placeholder:text-ui");
    expect(mirror.className).toContain("text-ui");
    expect(mirror.className).not.toContain("text-message");

    act(() => {
      root.render(
        <ComposerField
          value="Hello world"
          placeholder="Message Bridge…"
          onChange={() => {}}
          aria-label="Message Bridge"
        />,
      );
    });

    expect(mirror.className).toContain("text-message");
  });

  it("forwards refs and syncs overlay scrollTop with the textarea", () => {
    const ref = createRef<HTMLTextAreaElement>();
    const onScroll = vi.fn();
    act(() => {
      root.render(
        <ComposerField
          ref={ref}
          value="line 1\nline 2"
          onChange={() => {}}
          onScroll={onScroll}
          overlay={<span>line 1\nline 2</span>}
          overlayProps={{ "data-test-overlay": "" }}
        />,
      );
    });

    expect(ref.current).toBe(container.querySelector("textarea"));
    const overlay = container.querySelector<HTMLElement>("[data-test-overlay]")!;
    ref.current!.scrollTop = 42;
    act(() => {
      ref.current!.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(overlay.scrollTop).toBe(42);
    expect(onScroll).toHaveBeenCalledTimes(1);
  });

  it("gives the textarea, both mirrors and the overlay one fixed line height, empty and filled", () => {
    const draw = (value: string) => act(() => {
      root.render(
        <ComposerField value={value} placeholder="Message Bridge…" onChange={() => {}} overlay={<span>ghost</span>} overlayProps={{ "data-test-overlay": "" }} />,
      );
    });
    const textarea = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
    const mirror = () => container.querySelector<HTMLElement>("[data-composer-mirror]")!;
    const caretMirror = () => container.querySelector<HTMLElement>("[data-composer-caret-mirror]")!;
    const overlay = () => container.querySelector<HTMLElement>("[data-test-overlay]")!;
    const fontOf = (element: HTMLElement) => element.className.split(/\s+/).filter(name => /^(text-(ui|sm|message)|tracking-|leading-|font-mono)/.test(name)).sort();

    draw("");
    for (const element of [textarea(), mirror(), caretMirror(), overlay()]) {
      expect(element.className).toContain("leading-6");
      expect(element.className).not.toContain("leading-relaxed");
    }
    // Empty, the caret measures the placeholder, as the height mirror does.
    expect(fontOf(caretMirror())).toEqual(fontOf(mirror()));
    expect(fontOf(caretMirror())).toEqual(["leading-6", "text-ui", "tracking-normal"]);

    draw("Hello world");
    expect(fontOf(caretMirror())).toEqual(fontOf(textarea()));
    expect(fontOf(mirror())).toEqual(fontOf(textarea()));
    expect(fontOf(overlay())).toEqual(fontOf(textarea()));
  });

  it("hides the native caret and draws the chosen one only while focused with no selection", async () => {
    const frame = () => act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    const caret: CaretPreference = { style: "underline", blinking: "expand", motion: "on", width: 2, color: "accent" };
    act(() => {
      root.render(<ComposerField value="Hello" caret={caret} onChange={() => {}} />);
    });
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const drawn = container.querySelector<HTMLElement>("[data-composer-caret]")!;
    const ink = drawn.querySelector<HTMLElement>("[data-caret-ink]")!;
    expect(textarea.className).toContain("caret-transparent");
    expect(drawn.getAttribute("data-caret-style")).toBe("underline");
    expect(ink.getAttribute("data-blinking")).toBe("expand");
    expect(ink.className).toContain("bg-ring");
    expect(drawn.hidden).toBe(true);

    act(() => textarea.focus());
    textarea.setSelectionRange(2, 2);
    textarea.dispatchEvent(new Event("select"));
    await frame();
    expect(drawn.hidden).toBe(false);
    expect(drawn.style.transform).toMatch(/^translate\(/);
    expect(container.querySelector("[data-composer-caret-marker]")!.textContent).toBe("l");

    textarea.setSelectionRange(1, 4);
    textarea.dispatchEvent(new Event("select"));
    await frame();
    expect(drawn.hidden).toBe(true);

    textarea.setSelectionRange(3, 3);
    textarea.dispatchEvent(new Event("select"));
    await frame();
    expect(drawn.hidden).toBe(false);
    act(() => textarea.blur());
    await frame();
    expect(drawn.hidden).toBe(true);

    act(() => textarea.focus());
    act(() => {
      root.render(<ComposerField value="Hello" caret={caret} disabled onChange={() => {}} />);
    });
    expect(drawn.hidden).toBe(true);
  });

  it("watches its size only while focused, so a page's own resize watchers are left alone", () => {
    const live = new Set<object>();
    vi.stubGlobal("ResizeObserver", class {
      observe() { live.add(this); }
      unobserve() {}
      disconnect() { live.delete(this); }
    });
    try {
      act(() => {
        root.render(<ComposerField value="Hello" onChange={() => {}} />);
      });
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(live.size).toBe(0);
      act(() => textarea.focus());
      expect(live.size).toBe(1);
      act(() => textarea.blur());
      expect(live.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hides the drawn caret while dictation paints the text", () => {
    act(() => {
      root.render(<ComposerField value="Hello" onChange={() => {}} />);
    });
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const drawn = container.querySelector<HTMLElement>("[data-composer-caret]")!;
    act(() => {
      textarea.focus();
      textarea.setSelectionRange(5, 5);
      root.render(<ComposerField value="Hello " onChange={() => {}} />);
    });
    expect(drawn.hidden).toBe(false);
    act(() => {
      root.render(<ComposerField value="Hello " hideInputText overlay={<span>Hello there</span>} onChange={() => {}} />);
    });
    expect(drawn.hidden).toBe(true);
    expect(textarea.className).toContain("text-transparent");
    expect(textarea.className).toContain("caret-transparent");
  });

  it("follows the caret saved in Settings without a remount", () => {
    localStorage.setItem(CARET_STORAGE_KEY, JSON.stringify({ style: "line", blinking: "blink", motion: "off", width: 2, color: "text" }));
    act(() => {
      root.render(<ComposerField value="" onChange={() => {}} />);
    });
    const drawn = () => container.querySelector<HTMLElement>("[data-composer-caret]")!;
    expect(drawn().getAttribute("data-caret-style")).toBe("line");
    act(() => {
      localStorage.setItem(CARET_STORAGE_KEY, JSON.stringify({ style: "block", blinking: "solid", motion: "off", width: 2, color: "text" }));
      window.dispatchEvent(new Event(CARET_EVENT));
    });
    expect(drawn().getAttribute("data-caret-style")).toBe("block");
    expect(drawn().querySelector("[data-caret-ink]")!.getAttribute("data-blinking")).toBe("solid");
    localStorage.removeItem(CARET_STORAGE_KEY);
  });
});

describe("caretBox", () => {
  // A 15px marker whose content box is 18px tall, on a 24px line.
  const marker = { left: 40, top: 3, height: 18, charWidth: 8.4, fontSize: 15 };

  it("sizes every type to the text and centers it on the marker", () => {
    const line = caretBox({ style: "line", width: 3 }, marker);
    expect(line).toEqual({ x: 40, y: 3, width: 3, height: 18 });
    expect(caretBox({ style: "thinLine", width: 3 }, marker)).toEqual({ x: 40, y: 3, width: 1, height: 18 });
    expect(caretBox({ style: "block", width: 3 }, marker)).toEqual({ x: 40, y: 3, width: 8, height: 18 });
    expect(caretBox({ style: "blockOutline", width: 3 }, marker)).toEqual({ x: 40, y: 3, width: 8, height: 18 });
    expect(caretBox({ style: "underline", width: 3 }, marker)).toEqual({ x: 40, y: 19, width: 8, height: 2 });
    expect(caretBox({ style: "thinUnderline", width: 3 }, marker)).toEqual({ x: 40, y: 20, width: 8, height: 1 });
  });

  it("matches a smaller placeholder rather than the line box", () => {
    const placeholder = caretBox({ style: "line", width: 2 }, { left: 0, top: 4, height: 16, charWidth: 0, fontSize: 13 });
    expect(placeholder.height).toBe(16);
    expect(placeholder.y + placeholder.height / 2).toBe(4 + 16 / 2);
  });

  it("gives a block at the end of the text a width from the font size", () => {
    expect(caretBox({ style: "block", width: 2 }, { ...marker, charWidth: 0 }).width).toBe(8);
  });
});
