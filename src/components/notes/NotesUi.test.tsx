// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoGrow } from "./NotesUi";

let host: HTMLDivElement;
let root: Root;
let fonts: EventTarget;
let needed = 49;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fonts = new EventTarget();
  Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
  vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(() => needed);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "fonts");
});

function Title({ value }: { value: string }) {
  const box = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(box, value);
  return <textarea ref={box} value={value} readOnly />;
}

describe("useAutoGrow", () => {
  it("measures again once the font has loaded, so a title that now wraps is not cut off", () => {
    needed = 49;
    act(() => root.render(<Title value="A long title" />));
    const box = host.querySelector("textarea")!;
    expect(box.style.height).toBe("49px");
    needed = 98;
    fonts.dispatchEvent(new Event("loadingdone"));
    expect(box.style.height).toBe("98px");
  });
});
