// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatOptionsControl } from "./ChatOptionsControl";
import type { ResolvedChatSettings } from "../protocol/generated/protocol";

const settings = { activeTurnInput: "queue", projectId: "p1", sources: { model: "application", access: "project" } } as unknown as ResolvedChatSettings;

describe("ChatOptionsControl", () => {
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
    document.body.innerHTML = "";
  });

  async function open() {
    await act(async () => root.render(<ChatOptionsControl settings={settings} onInputChange={vi.fn()} onContinue={vi.fn()} onOpenDefaults={vi.fn()} />));
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Chat settings"]')!;
    await act(async () => trigger.click());
    return document.querySelector<HTMLElement>('[data-slot="popover-popup"]')!;
  }

  it("is a quiet icon button that opens a popover", async () => {
    await act(async () => root.render(<ChatOptionsControl settings={settings} onInputChange={vi.fn()} onOpenDefaults={vi.fn()} />));
    expect(container.querySelector("details")).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Chat settings"]')!;
    expect(trigger).not.toBeNull();
    expect(document.querySelector('[data-slot="popover-popup"]')).toBeNull();
    await act(async () => trigger.click());
    expect(document.querySelector('[data-slot="popover-popup"]')).not.toBeNull();
  });

  it("offers both running modes inside the panel and marks the active one", async () => {
    const group = (await open()).querySelector('[aria-label="Chat input while running"]')!;
    const items = [...group.querySelectorAll("button")];
    expect(items.map(item => item.textContent)).toEqual(["Steer", "Queue"]);
    expect(items.map(item => item.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  });

  it("lays the actions out as full-width, left-aligned rows after a separator", async () => {
    const panel = await open();
    expect(panel.querySelector('[data-slot="separator"]')).not.toBeNull();
    const actions = [...panel.querySelectorAll("button")].filter(button => !button.closest('[role="group"]'));
    expect(actions.map(button => button.textContent)).toEqual([
      "Change agent or mode in a continuation…",
      "Save as this project's defaults",
      "Save as application defaults",
      "Edit new chat defaults…",
    ]);
    for (const button of actions) {
      expect(button.className).toContain("w-full");
      expect(button.className).toContain("text-left");
    }
  });

  it("shows where the model and access came from on separate lines", async () => {
    const list = (await open()).querySelector("dl")!;
    expect([...list.querySelectorAll("dt")].map(term => term.textContent)).toEqual(["Model", "Access"]);
    expect(list.querySelectorAll("dd")).toHaveLength(2);
  });
});
