// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { ChatOptionsControl, computeChatOptionsLayout } from "./ChatOptionsControl";
import type { ResolvedChatSettings } from "../protocol/generated/protocol";
import type { AgentDefinition, ChatTools } from "../types";

const reviewer = { id: "reviewer", name: "Reviewer", role: "review", enabled: true } as AgentDefinition;
const threeOff: ChatTools = {
  harness: "codex",
  account: null,
  choice: { harness: "codex", account: null, serversOff: ["github", "linear", "slack"], codexSkillsOff: [] },
  items: ["github", "linear", "slack", "sentry"].map(id => ({ id, kind: "server", label: id, group: "MCP servers", state: id === "sentry" ? "on" : "off", fixedReason: null, seen: true, tokens: null })),
  sources: [],
  selection: { revision: 1, harness: "codex", account: null, applies: true, notAppliedReason: null },
};
const settings = { activeTurnInput: "queue", projectId: "p1", sources: { model: "application", access: "project" } } as unknown as ResolvedChatSettings;

function rect(partial: Partial<DOMRect>): DOMRect {
  const left = partial.left ?? 0;
  const top = partial.top ?? 0;
  const width = partial.width ?? 32;
  const height = partial.height ?? 32;
  return {
    left,
    top,
    width,
    height,
    right: partial.right ?? left + width,
    bottom: partial.bottom ?? top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("computeChatOptionsLayout", () => {
  it("returns null for a zero-sized trigger", () => {
    expect(computeChatOptionsLayout(rect({ width: 0, height: 0 }), { width: 1200, height: 800 })).toBeNull();
  });

  it("opens upward and left-aligned on a normal desktop viewport", () => {
    const fit = computeChatOptionsLayout(rect({ left: 420, top: 700, width: 32, height: 32 }), { width: 1280, height: 800 }, 220)!;
    expect(fit).toEqual({ left: 420, width: 320, side: "up", bottom: 108, maxHeight: 684 });
  });

  it("clamps to the right and left viewport margins", () => {
    const nearRight = computeChatOptionsLayout(rect({ left: 360, top: 500 }), { width: 400, height: 600 })!;
    expect(nearRight.left).toBe(72); // 400 - 320 - 8
    expect(nearRight.width).toBe(320);

    const nearLeft = computeChatOptionsLayout(rect({ left: -20, top: 500 }), { width: 400, height: 600 })!;
    expect(nearLeft.left).toBe(8);
  });

  it("shrinks panel width on very narrow viewports and restores full width when widened", () => {
    const narrow = computeChatOptionsLayout(rect({ left: 160, top: 400 }), { width: 280, height: 500 })!;
    expect(narrow.width).toBe(264); // 280 - 16
    expect(narrow.left).toBe(8);

    const widened = computeChatOptionsLayout(rect({ left: 160, top: 400 }), { width: 1000, height: 500 })!;
    expect(widened.width).toBe(320);
    expect(widened.left).toBe(160);
  });

  it("flips downward when near the top edge and room below is greater", () => {
    const fit = computeChatOptionsLayout(rect({ left: 40, top: 60, width: 32, height: 32 }), { width: 400, height: 600 }, 240)!;
    expect(fit).toEqual({ left: 40, width: 320, side: "down", top: 100, maxHeight: 492 });
  });

  it("clamps maxHeight to available vertical space on short viewports", () => {
    const fit = computeChatOptionsLayout(rect({ left: 100, top: 200, width: 32, height: 32 }), { width: 800, height: 260 }, 240)!;
    expect(fit.side).toBe("up");
    expect(fit.maxHeight).toBe(184); // 200 - 8 - 8
    expect(fit.bottom).toBe(68); // 260 - 200 + 8
  });
});

describe("ChatOptionsControl", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    container = document.createElement("div");
    container.className = "overflow-hidden";
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  async function openControl(props: Partial<Parameters<typeof ChatOptionsControl>[0]> = {}) {
    await act(async () => root.render(
      <ChatOptionsControl settings={settings} onInputChange={vi.fn()} onContinue={vi.fn()} onOpenDefaults={vi.fn()} {...props} />,
    ));
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Options"]')!;
    await act(async () => trigger.click());
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Options"]')!;
    return { trigger, dialog };
  }

  it("offers both running modes inside the panel and marks the active one", async () => {
    const { dialog } = await openControl();
    const group = dialog.querySelector('[aria-label="Chat input while running"]')!;
    const items = [...group.querySelectorAll("button")];
    expect(items.map(item => item.textContent)).toEqual(["Steer", "Queue"]);
    expect(items.map(item => item.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  });

  it("lays the actions out as full-width, left-aligned rows", async () => {
    const { dialog } = await openControl();
    const actions = [...dialog.querySelectorAll("button")].filter(button => !button.closest('[role="group"]'));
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
    const { dialog } = await openControl();
    const list = dialog.querySelector("dl")!;
    expect([...list.querySelectorAll("dt")].map(term => term.textContent)).toEqual(["Model", "Access"]);
    expect(list.querySelectorAll("dd")).toHaveLength(2);
  });

  it("portals outside overflow-hidden ancestors, clamps/flips, and recovers width across resizes", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect({ top: 60, left: 40, width: 32, height: 32 }));
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });

    const { trigger, dialog } = await openControl();
    expect(dialog.parentElement).toBe(document.body);
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.dataset.side).toBe("down");
    expect(dialog.style.left).toBe("40px");
    expect(dialog.style.top).toBe("100px");
    expect(dialog.style.width).toBe("320px");

    // Shrink viewport narrower than 320px -> panel shrinks with 8px margins.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 280 });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(dialog.style.width).toBe("264px");
    expect(dialog.style.left).toBe("8px");

    // Widen back out -> full 320px width is restored.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(dialog.style.width).toBe("320px");
    expect(dialog.style.left).toBe("40px");

    // Inside pointerdown keeps dialog open; outside pointerdown closes it.
    await act(async () => dialog.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(document.body.querySelector('[role="dialog"][aria-label="Options"]')).not.toBeNull();

    // Escape closes the dialog and returns focus to the trigger.
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(document.body.querySelector('[role="dialog"][aria-label="Options"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on outside pointerdown and when navigation actions are clicked", async () => {
    const onContinue = vi.fn();
    const onOpenDefaults = vi.fn();
    const { trigger, dialog } = await openControl({ onContinue, onOpenDefaults });

    await act(async () => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(document.body.querySelector('[role="dialog"][aria-label="Options"]')).toBeNull();

    await act(async () => trigger.click());
    const continueBtn = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent?.includes("continuation"))!;
    await act(async () => continueBtn.click());
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"][aria-label="Options"]')).toBeNull();

    await act(async () => trigger.click());
    const defaultsBtn = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent?.includes("Edit new chat defaults"))!;
    await act(async () => defaultsBtn.click());
    expect(onOpenDefaults).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"][aria-label="Options"]')).toBeNull();
    expect(dialog).toBeDefined();
  });

  it("draws an icon-only trigger while every option is at its default", async () => {
    await act(async () => root.render(<ChatOptionsControl settings={settings} onInputChange={vi.fn()} onContinue={vi.fn()} onOpenDefaults={vi.fn()} />));
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Options"]')!;
    expect(trigger.textContent).toBe("");
  });

  it("names the chosen agent and the left-out tools on the trigger", async () => {
    vi.spyOn(bridgeApi, "chatTools").mockResolvedValue(threeOff);
    await act(async () => root.render(<ChatOptionsControl
      settings={settings} onInputChange={vi.fn()} onContinue={vi.fn()} onOpenDefaults={vi.fn()}
      tools={{ sessionId: "s-1", harness: "codex" }}
      agents={{ agents: [reviewer], selected: reviewer, onSelect: vi.fn() }}
    />));
    for (let round = 0; round < 4; round += 1) await act(async () => { await Promise.resolve(); });
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Options:"]')!;
    expect(trigger.getAttribute("aria-label")).toBe("Options: Reviewer, 3 tools off");
    expect(trigger.textContent).toBe("Reviewer · 3 tools off");
  });

  it("opens the tools panel from its row and anchors it to the Options trigger", async () => {
    vi.spyOn(bridgeApi, "chatTools").mockResolvedValue(threeOff);
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const { dialog } = await openControl({ tools: { sessionId: "s-1", harness: "codex" } });
    for (let round = 0; round < 4; round += 1) await act(async () => { await Promise.resolve(); });
    const toolsRow = [...dialog.querySelectorAll("button")].find(button => button.textContent?.startsWith("Tools"))!;
    expect(toolsRow.textContent).toContain("3 off");
    await act(async () => toolsRow.click());
    for (let round = 0; round < 4; round += 1) await act(async () => { await Promise.resolve(); });
    expect(document.body.querySelector('[role="dialog"][aria-label="Options"]')).toBeNull();
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    expect(container.querySelector("button[aria-haspopup='menu']")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("picks an agent, clears it, and offers a new one", async () => {
    const onSelect = vi.fn();
    const onCreate = vi.fn();
    const { trigger } = await openControl({ agents: { agents: [reviewer], selected: null, onSelect, onCreate } });
    const group = () => document.body.querySelector<HTMLElement>('[role="dialog"] [role="group"][aria-label="Agent"]')!;
    const rows = () => [...group().querySelectorAll<HTMLButtonElement>("button")];
    expect(rows().map(button => button.textContent)).toEqual(["No agent", "Reviewer", "New agent…"]);
    expect(rows()[0].getAttribute("aria-pressed")).toBe("true");
    await act(async () => rows()[1].click());
    expect(onSelect).toHaveBeenCalledWith(reviewer);
    await act(async () => trigger.click());
    await act(async () => rows()[2].click());
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("starts a new chat with different settings from a started chat", async () => {
    const onNewChat = vi.fn();
    const { dialog } = await openControl({ onNewChat });
    const action = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "New chat with different settings…")!;
    await act(async () => action.click());
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"][aria-label="Options"]')).toBeNull();
  });
});
