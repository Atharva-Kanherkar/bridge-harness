// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CARET_EVENT, DEFAULT_CARET, useCaretSettings, writeCaret } from "./caretSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("useCaretSettings", () => {
  it("picks up a change made after its first render but before it listens", () => {
    const seen: string[] = [];
    // An earlier sibling's effect runs after the reader renders and before the reader's own effect.
    function EarlyWriter() {
      useEffect(() => {
        writeCaret({ ...DEFAULT_CARET, style: "block" });
        window.dispatchEvent(new Event(CARET_EVENT));
      }, []);
      return null;
    }
    function Reader() {
      const [caret] = useCaretSettings();
      seen.push(caret.style);
      return null;
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(<><EarlyWriter /><Reader /></>));
    expect(seen[0]).toBe("line");
    expect(seen.at(-1)).toBe("block");
    act(() => root.unmount());
  });
});
