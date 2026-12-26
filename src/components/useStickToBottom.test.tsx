// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useStickToBottom } from "./useStickToBottom";

function Harness({ enabled, content, threshold }: { enabled: boolean; content: string; threshold?: number }) {
  const { containerRef, contentRef } = useStickToBottom({
    enabled,
    contentKey: content,
    threshold,
  });
  return (
    <div ref={containerRef} data-testid="scroll-container">
      <div ref={contentRef} data-testid="scroll-content">
        {content}
      </div>
    </div>
  );
}

function setScrollGeometry(el: HTMLElement, { clientHeight, scrollHeight }: { clientHeight: number; scrollHeight: number }) {
  Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight });
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight });
}

describe("useStickToBottom", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const container = () => host.querySelector<HTMLDivElement>('[data-testid="scroll-container"]')!;

  it("auto-scrolls to the bottom while pinned, unpins on user scroll up, and re-pins near the bottom", () => {
    act(() => root.render(<Harness enabled content="line 1" />));
    const el = container();
    setScrollGeometry(el, { clientHeight: 192, scrollHeight: 400 });

    // Content update while pinned jumps to bottom (400 - 192 = 208).
    act(() => root.render(<Harness enabled content="line 1\nline 2" />));
    expect(el.scrollTop).toBe(208);
    expect(el.hasAttribute("data-scrolled-from-top")).toBe(true);

    // Asynchronous scroll event from our own programmatic scroll must not unpin
    // even if scrollHeight has already grown further.
    setScrollGeometry(el, { clientHeight: 192, scrollHeight: 500 });
    act(() => { el.dispatchEvent(new Event("scroll")); });
    act(() => root.render(<Harness enabled content="line 1\nline 2\nline 3" />));
    expect(el.scrollTop).toBe(308);

    // User scrolls upward -> unpins.
    el.scrollTop = 120;
    act(() => { el.dispatchEvent(new Event("scroll")); });

    // New content arrives -> stays at user's scroll position (120).
    setScrollGeometry(el, { clientHeight: 192, scrollHeight: 620 });
    act(() => root.render(<Harness enabled content="line 1\nline 2\nline 3\nline 4" />));
    expect(el.scrollTop).toBe(120);

    // User scrolls back within the 16px threshold of bottom (620 - 192 = 428; 418 is 10px away).
    el.scrollTop = 418;
    act(() => { el.dispatchEvent(new Event("scroll")); });

    // Next update resumes following the tail (700 - 192 = 508).
    setScrollGeometry(el, { clientHeight: 192, scrollHeight: 700 });
    act(() => root.render(<Harness enabled content="line 1\nline 2\nline 3\nline 4\nline 5" />));
    expect(el.scrollTop).toBe(508);
  });

  it("tracks scrolledFromTop at the top edge", () => {
    act(() => root.render(<Harness enabled={false} content="completed thought" />));
    const el = container();
    setScrollGeometry(el, { clientHeight: 192, scrollHeight: 400 });
    expect(el.hasAttribute("data-scrolled-from-top")).toBe(false);

    el.scrollTop = 24;
    act(() => { el.dispatchEvent(new Event("scroll")); });
    expect(el.hasAttribute("data-scrolled-from-top")).toBe(true);

    el.scrollTop = 0;
    act(() => { el.dispatchEvent(new Event("scroll")); });
    expect(el.hasAttribute("data-scrolled-from-top")).toBe(false);
  });

  it("re-pins and jumps to the bottom when enabled toggles from false to true", () => {
    act(() => root.render(<Harness enabled={false} content="line 1\nline 2" />));
    const el = container();
    setScrollGeometry(el, { clientHeight: 192, scrollHeight: 480 });
    expect(el.scrollTop).toBe(0);

    act(() => root.render(<Harness enabled content="line 1\nline 2" />));
    expect(el.scrollTop).toBe(288);
  });

  it("follows ResizeObserver height growth while pinned and ignores it when unpinned", () => {
    let observerCallback: ResizeObserverCallback | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    try {
      act(() => root.render(<Harness enabled content="line 1" />));
      const el = container();
      setScrollGeometry(el, { clientHeight: 192, scrollHeight: 350 });

      act(() => { observerCallback?.([], {} as ResizeObserver); });
      expect(el.scrollTop).toBe(158);

      // User scrolls up -> unpins.
      el.scrollTop = 40;
      act(() => { el.dispatchEvent(new Event("scroll")); });

      setScrollGeometry(el, { clientHeight: 192, scrollHeight: 500 });
      act(() => { observerCallback?.([], {} as ResizeObserver); });
      expect(el.scrollTop).toBe(40);
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });
});
