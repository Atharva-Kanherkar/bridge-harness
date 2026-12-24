// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ComposerRowPreview } from "./ComposerRowPreview";

// Contract: testing/fix-composer-zoom-overlap-1565.md §Unit Tests. The layout
// itself is checked in a browser by scripts/check-composer-row.mjs; this only
// pins the fixture that check depends on.
let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  // The tools control loads its state from the mock backend; let it land.
  await act(async () => { root.render(<ComposerRowPreview />); await new Promise(resolve => setTimeout(resolve, 0)); });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the composer row preview", () => {
  it("draws every state of the row at one width, each with its submit button", () => {
    const cases = [...host.querySelectorAll<HTMLElement>("[data-composer-case]")];
    expect(cases.map(section => section.dataset.composerCase)).toEqual(["picker", "no-picker", "tools-off", "working", "dictating"]);
    for (const section of cases) {
      expect(section.querySelector<HTMLElement>("[data-composer-width]")?.style.width).toBe("428px");
      expect(section.querySelector('button[type="submit"]')).not.toBeNull();
      expect([...section.querySelectorAll("button")].some(button => button.textContent === "Set up voice")).toBe(section.dataset.composerCase !== "dictating");
    }
  });

  it("draws the controls that only some chats have", () => {
    const section = (id: string) => host.querySelector<HTMLElement>(`[data-composer-case="${id}"]`)!;
    expect(section("tools-off").textContent).toContain("2 off");
    expect(section("working").querySelector('button[aria-label="Stop"]')).not.toBeNull();
    expect(section("working").querySelector('button[type="submit"]')!.textContent).toBe("Steer");
    expect(section("dictating").querySelector('button[aria-label="Stop dictating"]')).not.toBeNull();
  });

  it("draws the no-picker composer with the plain harness label and the access chip, as an imported chat does", () => {
    const [picker, plain] = [...host.querySelectorAll<HTMLElement>("[data-composer-case]")];
    expect(plain.querySelector("[data-composer-harness-label]")?.textContent).toBe("Claude");
    expect(plain.querySelector('button[aria-label="Access: Full access"]')).not.toBeNull();
    expect(picker.querySelector("[data-composer-harness-label]")).toBeNull();
    expect(picker.querySelector('button[aria-haspopup="dialog"]')?.getAttribute("aria-label")).toMatch(/^Chat model: /);
  });
});
