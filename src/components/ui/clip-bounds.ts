export interface ClipBounds {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * The part of the window an absolutely placed child of `element` can be seen
 * in: the window, cut by every ancestor that clips or scrolls. A panel that
 * fits the window can still be hidden behind a toolbar or cut by its pane.
 */
export function clipBounds(element: Element): ClipBounds {
  const bounds = { top: 0, right: window.innerWidth, bottom: window.innerHeight, left: 0 };
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const clips = (value: string) => /(auto|scroll|hidden|clip)/.test(value || style.overflow);
    const clipsX = clips(style.overflowX);
    const clipsY = clips(style.overflowY);
    if (!clipsX && !clipsY) continue;
    const rect = parent.getBoundingClientRect();
    if (clipsY) {
      bounds.top = Math.max(bounds.top, rect.top);
      bounds.bottom = Math.min(bounds.bottom, rect.bottom);
    }
    if (clipsX) {
      bounds.left = Math.max(bounds.left, rect.left);
      bounds.right = Math.min(bounds.right, rect.right);
    }
  }
  return bounds;
}

/** Runs `measure` now and whenever something around `element` resizes or scrolls. */
export function followLayout(element: Element, measure: () => void): () => void {
  measure();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
  for (let node: Element | null = element; node; node = node.parentElement) observer?.observe(node);
  window.addEventListener("resize", measure);
  window.addEventListener("scroll", measure, true);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", measure);
    window.removeEventListener("scroll", measure, true);
  };
}
