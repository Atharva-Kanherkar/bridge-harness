import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const DEFAULT_THRESHOLD_PX = 16;
const TOP_FADE_THRESHOLD_PX = 2;

export interface UseStickToBottomOptions {
  /** Whether auto-scrolling to the bottom on content growth is active. */
  enabled: boolean;
  /** Value that changes when streamed content updates (handles environments without ResizeObserver updates). */
  contentKey?: unknown;
  /** Distance from the bottom (in px) within which the viewport counts as pinned. */
  threshold?: number;
}

export interface UseStickToBottomResult {
  containerRef: (node: HTMLDivElement | null) => void;
  contentRef: (node: HTMLDivElement | null) => void;
}

/** Marks `el` with `data-scrolled-from-top` while anything is scrolled out above it, for a fade under its top edge. */
export function syncTopFadeAttribute(el: HTMLElement) {
  if (el.scrollTop > TOP_FADE_THRESHOLD_PX) {
    el.setAttribute("data-scrolled-from-top", "");
  } else {
    el.removeAttribute("data-scrolled-from-top");
  }
}

/**
 * Standard follow-tail scroll behavior for live streaming viewports.
 *
 * Keeps pinned state in a ref and mirrors the top-edge threshold onto the
 * `data-scrolled-from-top` attribute so scroll ticks trigger zero React
 * re-renders. Programmatic scrolls are tracked so their resulting scroll events
 * never falsely unpin the viewport; any user scroll away from the bottom
 * unpins, and scrolling back within `threshold` px of the bottom re-pins.
 */
export function useStickToBottom({
  enabled,
  contentKey,
  threshold = DEFAULT_THRESHOLD_PX,
}: UseStickToBottomOptions): UseStickToBottomResult {
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const lastProgrammaticScrollTopRef = useRef<number | null>(null);

  const containerRef = useCallback((node: HTMLDivElement | null) => {
    setContainerEl(node);
  }, []);

  const contentRef = useCallback((node: HTMLDivElement | null) => {
    setContentEl(node);
  }, []);

  const scrollToBottom = useCallback((el: HTMLDivElement) => {
    const target = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - target) > 0.5) {
      el.scrollTop = target;
      lastProgrammaticScrollTopRef.current = el.scrollTop;
    }
    syncTopFadeAttribute(el);
  }, []);

  // Attach scroll listener whenever the container mounts so both live
  // follow-tail and top-fade tracking stay accurate.
  useEffect(() => {
    if (!containerEl) return;

    const handleScroll = () => {
      const currentScrollTop = containerEl.scrollTop;
      syncTopFadeAttribute(containerEl);

      if (
        lastProgrammaticScrollTopRef.current !== null &&
        Math.abs(currentScrollTop - lastProgrammaticScrollTopRef.current) <= 1
      ) {
        lastProgrammaticScrollTopRef.current = null;
        return;
      }
      lastProgrammaticScrollTopRef.current = null;

      if (!enabled) return;
      const distanceFromBottom = containerEl.scrollHeight - currentScrollTop - containerEl.clientHeight;
      pinnedRef.current = distanceFromBottom <= threshold;
    };

    containerEl.addEventListener("scroll", handleScroll, { passive: true });
    return () => containerEl.removeEventListener("scroll", handleScroll);
  }, [containerEl, enabled, threshold]);

  // Re-pin and jump to the latest line whenever auto-follow activates
  // (e.g., opening a live streaming thought).
  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    pinnedRef.current = true;
    if (containerEl) scrollToBottom(containerEl);
  }, [enabled, containerEl, scrollToBottom]);

  // Follow newly streamed content while pinned.
  useIsomorphicLayoutEffect(() => {
    if (!enabled || !pinnedRef.current || !containerEl) return;
    scrollToBottom(containerEl);
  }, [enabled, contentKey, containerEl, scrollToBottom]);

  // Follow layout-driven content growth (line wrapping, font load, markdown blocks).
  useEffect(() => {
    if (!enabled || !containerEl || !contentEl || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) {
        scrollToBottom(containerEl);
      }
    });
    observer.observe(contentEl);
    return () => observer.disconnect();
  }, [enabled, containerEl, contentEl, scrollToBottom]);

  return { containerRef, contentRef };
}
