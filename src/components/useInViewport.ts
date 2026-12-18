import { useEffect, useRef, useState, type RefObject } from "react";

const DEFAULT_ROOT_MARGIN = "200px";

interface Watcher {
  observer: IntersectionObserver;
  callbacks: Map<Element, () => void>;
}

const watchers = new Map<Element | null, Map<string, Watcher>>();

function scrollParent(element: Element): Element | null {
  let node = element.parentElement;
  while (node) {
    const style = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(style.overflowY)) return node;
    node = node.parentElement;
  }
  return null;
}

function watch(element: Element, root: Element | null, rootMargin: string, onVisible: () => void): () => void {
  let byMargin = watchers.get(root);
  if (!byMargin) {
    byMargin = new Map();
    watchers.set(root, byMargin);
  }
  let watcher = byMargin.get(rootMargin);
  if (!watcher) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const callback = callbacks.get(entry.target);
        if (!callback) continue;
        callbacks.delete(entry.target);
        observer.unobserve(entry.target);
        callback();
      }
      if (callbacks.size === 0) {
        observer.disconnect();
        if (byMargin!.get(rootMargin)?.callbacks === callbacks) {
          byMargin!.delete(rootMargin);
          if (byMargin!.size === 0 && watchers.get(root) === byMargin) watchers.delete(root);
        }
      }
    }, { root, rootMargin });
    watcher = { observer, callbacks };
    byMargin.set(rootMargin, watcher);
  }
  watcher.callbacks.set(element, onVisible);
  watcher.observer.observe(element);
  return () => {
    watcher!.callbacks.delete(element);
    watcher!.observer.unobserve(element);
    if (watcher!.callbacks.size === 0) {
      watcher!.observer.disconnect();
      if (byMargin!.get(rootMargin) === watcher) {
        byMargin!.delete(rootMargin);
        if (byMargin!.size === 0 && watchers.get(root) === byMargin) watchers.delete(root);
      }
    }
  };
}

export function useInViewport<T extends Element>(rootMargin = DEFAULT_ROOT_MARGIN): [RefObject<T>, boolean] {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (visible) return;
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    return watch(element, scrollParent(element), rootMargin, () => setVisible(true));
  }, [rootMargin, visible]);

  return [ref, visible];
}
