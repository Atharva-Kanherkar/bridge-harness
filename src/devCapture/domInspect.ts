import type { CaptureRegion, ElementContext } from "./types";

interface ReactDebugSource {
  fileName?: string;
  lineNumber?: number;
  columnNumber?: number;
}

interface ReactFiberLike {
  type?: unknown;
  return?: ReactFiberLike | null;
  _debugSource?: ReactDebugSource | null;
  _debugOwner?: ReactFiberLike | null;
}

const SKIP_COMPONENT_NAMES = new Set([
  "Fragment",
  "Suspense",
  "StrictMode",
  "Provider",
  "Consumer",
  "ContextProvider",
  "ContextConsumer",
  "Anonymous",
]);

function normalizeSourcePath(fileName: string): string {
  const normalized = fileName.replace(/\\/g, "/");
  const srcIndex = normalized.lastIndexOf("/src/");
  if (srcIndex >= 0) return normalized.slice(srcIndex + 1);
  return normalized;
}

function componentNameOf(fiber: ReactFiberLike): string | null {
  const type = fiber.type;
  if (!type || typeof type === "string") return null;
  if (typeof type === "function") {
    const fn = type as { displayName?: string; name?: string };
    const name = fn.displayName || fn.name || "";
    return name && !SKIP_COMPONENT_NAMES.has(name) ? name : null;
  }
  if (typeof type === "object") {
    const obj = type as {
      displayName?: string;
      render?: { displayName?: string; name?: string };
      type?: { displayName?: string; name?: string };
    };
    const name = obj.displayName
      || obj.render?.displayName
      || obj.render?.name
      || obj.type?.displayName
      || obj.type?.name
      || "";
    return name && !SKIP_COMPONENT_NAMES.has(name) ? name : null;
  }
  return null;
}

function formatDebugSource(source?: ReactDebugSource | null): string | null {
  if (!source?.fileName) return null;
  const file = normalizeSourcePath(source.fileName);
  if (typeof source.lineNumber === "number" && source.lineNumber > 0) {
    return `${file}:${source.lineNumber}`;
  }
  return file;
}

export function reactFiberForElement(element: Element): ReactFiberLike | null {
  const record = element as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
      const fiber = record[key];
      if (fiber && typeof fiber === "object") return fiber as ReactFiberLike;
    }
  }
  return null;
}

export function extractReactInfo(fiber: ReactFiberLike | null): {
  componentStack: string[];
  sourceLocation: string | null;
} {
  const stack: string[] = [];
  let sourceLocation: string | null = null;
  let current: ReactFiberLike | null | undefined = fiber;
  let steps = 0;

  while (current && steps < 40) {
    steps += 1;
    if (!sourceLocation) {
      const fromFiber = formatDebugSource(current._debugSource);
      if (fromFiber) sourceLocation = fromFiber;
    }
    const name = componentNameOf(current);
    if (name && stack[stack.length - 1] !== name) {
      stack.push(name);
      if (stack.length >= 6) break;
    }
    current = current.return;
  }

  return {
    componentStack: stack.reverse(),
    sourceLocation,
  };
}

function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function selectorSegment(element: Element): string {
  const tag = element.tagName.toLowerCase();
  if (element.id) return `${tag}#${element.id}`;

  const priorityAttrs = ["data-testid", "data-key", "data-slot", "role", "aria-label"];
  for (const attr of priorityAttrs) {
    const value = element.getAttribute(attr);
    if (value && value.length <= 48) {
      return `${tag}[${attr}="${escapeAttrValue(value)}"]`;
    }
  }

  const parent = element.parentElement;
  if (parent) {
    const sameTag = Array.from(parent.children).filter(child => child.tagName === element.tagName);
    if (sameTag.length > 1) {
      const index = sameTag.indexOf(element) + 1;
      return `${tag}:nth-of-type(${index})`;
    }
  }
  return tag;
}

export function buildElementSelector(element: Element): string {
  const parts: string[] = [];
  let current: Element | null = element;
  while (current && current.tagName.toLowerCase() !== "body" && current.tagName.toLowerCase() !== "html" && parts.length < 4) {
    const segment = selectorSegment(current);
    parts.unshift(segment);
    if (current.id || current.hasAttribute("data-testid") || current.hasAttribute("data-key")) {
      break;
    }
    current = current.parentElement;
  }
  return parts.join(" > ") || element.tagName.toLowerCase();
}

export function describeElement(element: Element): ElementContext {
  const rect = element.getBoundingClientRect();
  const fiber = reactFiberForElement(element);
  const { componentStack, sourceLocation } = extractReactInfo(fiber);
  const rawText = (element.textContent ?? "").replace(/\s+/g, " ").trim();
  const textPreview = rawText ? (rawText.length > 80 ? `${rawText.slice(0, 79)}…` : rawText) : null;

  return {
    componentStack,
    sourceLocation,
    selector: buildElementSelector(element),
    tagName: element.tagName.toLowerCase(),
    role: element.getAttribute("role"),
    ariaLabel: element.getAttribute("aria-label"),
    textPreview,
    rect: {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
  };
}

/**
 * Returns the deepest app DOM element at viewport coordinates `(x, y)`, skipping
 * any elements belonging to the Dev Capture overlay (`[data-dev-capture-ui]`).
 */
export function elementUnderCapturePoint(clientX: number, clientY: number): Element | null {
  if (typeof document === "undefined" || typeof document.elementsFromPoint !== "function") return null;
  const elements = document.elementsFromPoint(clientX, clientY);
  for (const el of elements) {
    if (el.closest("[data-dev-capture-ui]")) continue;
    if (el === document.documentElement || el === document.body) continue;
    return el;
  }
  return null;
}

export function inspectRegionContext(region: CaptureRegion): ElementContext | null {
  const cx = region.x + region.width / 2;
  const cy = region.y + region.height / 2;
  const target = elementUnderCapturePoint(cx, cy);
  return target ? describeElement(target) : null;
}
