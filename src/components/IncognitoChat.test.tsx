// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncognitoNotice, IncognitoToggle, harnessKeepsNothing } from "./IncognitoChat";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("IncognitoNotice", () => {
  it("says a harness with a keep-nothing mode saves no session either", () => {
    act(() => root.render(<IncognitoNotice harness="claude" onEnd={() => {}} />));
    expect(container.textContent).toMatch(/Claude runs with no saved session either/);
  });

  it("warns that a harness with no keep-nothing mode may keep its own transcript", () => {
    act(() => root.render(<IncognitoNotice harness="cursor" onEnd={() => {}} />));
    expect(container.textContent).toMatch(/may keep its own transcript/);
  });

  it("ends the chat from its button", () => {
    const onEnd = vi.fn();
    act(() => root.render(<IncognitoNotice harness="codex" onEnd={onEnd} />));
    const end = [...container.querySelectorAll("button")].find(button => button.textContent === "End chat");
    act(() => end!.click());
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});

describe("IncognitoToggle", () => {
  it("reports the flipped state and exposes it as pressed", () => {
    const onChange = vi.fn();
    act(() => root.render(<IncognitoToggle pressed={false} onChange={onChange} />));
    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-pressed")).toBe("false");
    act(() => button.click());
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe("harnessKeepsNothing", () => {
  it("names the harnesses Bridge launches in a keep-nothing mode", () => {
    expect(["claude", "codex", "opencode", "pi"].every(harnessKeepsNothing)).toBe(true);
    expect(harnessKeepsNothing("cursor")).toBe(false);
  });
});
