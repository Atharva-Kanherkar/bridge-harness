import { useLayoutEffect, useState, type RefObject } from "react";

// the board's real size, so the tile count follows the window, the sidebar and zoom.
export function useMeasuredSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = (width: number, height: number) => setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
    const rect = element.getBoundingClientRect();
    update(rect.width, rect.height);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => { const box = entries[0]?.contentRect; if (box) update(box.width, box.height); });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}
