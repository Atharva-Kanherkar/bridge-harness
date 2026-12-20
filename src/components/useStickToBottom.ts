import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const DEFAULT_THRESHOLD_PX = 16;
const TOP_FADE_THRESHOLD_PX = 2;

export interface UseStickToBottomOptions {
  enabled: boolean;
  contentKey?: unknown;
  threshold?: number;
}

export interface UseStickToBottomResult {
  containerRef: (node: HTMLDivElement | null) => void;
  contentRef: (node: HTMLDivElement | null) => void;
}

function syncTopFadeAttribute(el: HTMLDivElement) {
  if (el.scrollTop > TOP_FADE_THRESHOLD_PX) {
    el.setAttribute("data-scrolled-from-top", "");
  } else {
    el.removeAttribute("data-scrolled-from-top");
  }
}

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

  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    pinnedRef.current = true;
    if (containerEl) scrollToBottom(containerEl);
  }, [enabled, containerEl, scrollToBottom]);

  useIsomorphicLayoutEffect(() => {
    if (!enabled || !pinnedRef.current || !containerEl) return;
    scrollToBottom(containerEl);
  }, [enabled, contentKey, containerEl, scrollToBottom]);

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
