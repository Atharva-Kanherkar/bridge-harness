// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerField, ComposerFrame } from "./composer";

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
});
