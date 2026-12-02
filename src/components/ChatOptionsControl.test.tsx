// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatOptionsControl } from "./ChatOptionsControl";
import type { ResolvedChatSettings } from "../protocol/generated/protocol";

const settings = { activeTurnInput: "queue", projectId: "p1", sources: { model: "application", access: "project" } } as unknown as ResolvedChatSettings;

function mount(props: Partial<Parameters<typeof ChatOptionsControl>[0]> = {}) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<ChatOptionsControl settings={settings} onInputChange={vi.fn()} onContinue={vi.fn()} onOpenDefaults={vi.fn()} {...props} />);
  return host;
}

describe("ChatOptionsControl", () => {
  it("offers both running modes inside the panel and marks the active one", () => {
    const group = mount().querySelector('[aria-label="Chat input while running"]')!;
    const items = [...group.querySelectorAll("button")];
    expect(items.map(item => item.textContent)).toEqual(["Steer", "Queue"]);
    expect(items.map(item => item.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  });

  it("lays the actions out as full-width, left-aligned rows", () => {
    const actions = [...mount().querySelectorAll("button")].filter(button => !button.closest('[role="group"]'));
    expect(actions.map(button => button.textContent)).toEqual([
      "Change agent or mode in a continuation…",
      "Save as this project's defaults",
      "Save as application defaults",
      "Edit new chat defaults…",
    ]);
    for (const button of actions) {
      expect(button.className).toContain("w-full");
      expect(button.className).toContain("justify-start");
    }
  });

  it("shows where the model and access came from on separate lines", () => {
    const list = mount().querySelector("dl")!;
    expect([...list.querySelectorAll("dt")].map(term => term.textContent)).toEqual(["Model", "Access"]);
    expect(list.querySelectorAll("dd")).toHaveLength(2);
  });
});
