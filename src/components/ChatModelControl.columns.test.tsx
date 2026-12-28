// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatModelControl, type ChatModelControlProps } from "./ChatModelControl";
import { MODEL_FAVORITES_STORAGE_KEY } from "../modelFavorites";
import type { AdapterDescriptor } from "../types";

// The picker inside a composer: one card with a list, its rail of providers,
// and the thinking slider along the bottom. The rail shows one provider at a time;
// search covers them all.

const adapters: AdapterDescriptor[] = [
  {
    id: "claude", label: "Claude", available: true, authState: "signed_in", version: "test", capabilities: ["messages", "reasoning"], unavailableReason: null,
    models: [
      { id: "sonnet", label: "Claude Sonnet", tier: "standard", defaultForTier: true, supportedEffortLevels: ["low", "high", "xhigh"] },
      { id: "opus", label: "Claude Opus", tier: "strong", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    ],
    defaultModel: "sonnet",
  },
  {
    id: "codex", label: "Codex", available: true, authState: "signed_in", version: "test", capabilities: ["messages", "reasoning"], unavailableReason: null,
    models: [
      { id: "gpt-luna", label: "GPT Luna", tier: "fast", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { id: "gpt-terra", label: "GPT Terra", tier: "standard", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high"] },
    ],
    defaultModel: "gpt-luna",
  },
];

let container: HTMLDivElement;
let root: Root;
const store = new Map<string, string>();
let original: PropertyDescriptor | undefined;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Favorites live in localStorage; a stub keeps each case's stars its own.
  original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  store.clear();
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
  vi.restoreAllMocks();
});

const baseProps = (overrides: Partial<ChatModelControlProps> = {}): ChatModelControlProps => ({
  adapters, harness: "claude", model: "opus", onChange: vi.fn(), effort: "high", onEffortChange: vi.fn(), ...overrides,
});

/** Mounts the control inside a composer frame, the way both composers host it. */
async function mount(props: ChatModelControlProps) {
  await act(async () => root.render(
    <div data-composer-frame="">
      <textarea aria-label="Message Bridge" />
      <ChatModelControl {...props} />
    </div>,
  ));
}

const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Choose a model"]');
const list = () => panel()!.querySelector<HTMLElement>('[data-testid="model-list"]');
const slider = () => panel()!.querySelector<HTMLElement>('[role="slider"]')!;
const rail = () => [...panel()!.querySelectorAll<HTMLButtonElement>("[data-rail]")];
const railItem = (label: string) => rail().find(item => item.getAttribute("aria-label") === label)!;
const lit = () => rail().filter(item => item.getAttribute("aria-current") === "true").map(item => item.getAttribute("aria-label"));
const search = () => panel()!.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
const row = (text: string) => [...panel()!.querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(button => button.textContent?.includes(text))!;
const rows = () => [...panel()!.querySelectorAll<HTMLElement>('button[role="option"]')].map(button => button.textContent);
const active = () => document.activeElement as HTMLElement | null;
const press = async (key: string, options: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  await act(async () => { (document.activeElement ?? document.body).dispatchEvent(event); });
  return event;
};
const typeSearch = async (text: string) => {
  const input = search();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const openPicker = () => act(async () => trigger().click());
const openOnSearch = async () => {
  await openPicker();
  await act(async () => search().focus());
};

describe("ChatModelControl thinking", () => {
  it("opens with the list over the slider, on the slider", async () => {
    await mount(baseProps());
    await openPicker();
    expect(active()).toBe(slider());
    expect(list()!.compareDocumentPosition(slider()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("starts a search when a letter is typed on the slider", async () => {
    await mount(baseProps());
    await openPicker();
    const typed = await press("l");
    expect(typed.defaultPrevented).toBe(true);
    expect(search().value).toBe("l");
    expect(active()).toBe(search());
    expect(rows()).toContain("GPT Luna");
  });

  it("leaves shortcuts and space alone on the slider", async () => {
    await mount(baseProps());
    await openPicker();
    await press("k", { metaKey: true });
    await press(" ");
    expect(search().value).toBe("");
    expect(active()).toBe(slider());
  });

  it("keeps the level and closes with Enter on the slider", async () => {
    const onEffortChange = vi.fn();
    await mount(baseProps({ onEffortChange }));
    await openPicker();
    await press("ArrowRight");
    expect(onEffortChange).toHaveBeenLastCalledWith("xhigh");
    const enter = await press("Enter");
    expect(enter.defaultPrevented).toBe(true);
    expect(panel()).toBeNull();
    expect(active()?.getAttribute("aria-label")).toBe("Message Bridge");
  });

  it("swaps the slider to the picked model's ladder", async () => {
    await mount(baseProps());
    await openOnSearch();
    await act(async () => railItem("Codex").click());
    await act(async () => row("GPT Luna").click());
    expect(slider().getAttribute("aria-valuemax")).toBe("5");
  });

  it("clears the search on a pick and shows the picked model's provider", async () => {
    await mount(baseProps());
    await openOnSearch();
    await typeSearch("luna");
    await press("Enter");
    expect(search().value).toBe("");
    expect(lit()).toEqual(["Codex"]);
    expect(row("GPT Luna").getAttribute("aria-selected")).toBe("true");
    expect(active()).toBe(slider());
  });
});

describe("ChatModelControl list", () => {
  it("shows the chat's own provider first, and one provider at a time", async () => {
    await mount(baseProps());
    await openOnSearch();
    expect(rail().map(item => item.getAttribute("aria-label"))).toEqual(["Favorites", "Claude", "Codex"]);
    expect(lit()).toEqual(["Claude"]);
    expect(rows()).toEqual(["Claude Sonnet", "Claude Opus"]);
    await act(async () => railItem("Codex").click());
    expect(lit()).toEqual(["Codex"]);
    expect(rows()).toEqual(["GPT Luna", "GPT Terra"]);
  });

  it("is the whole picker on a surface that does not do effort", async () => {
    await mount(baseProps({ effort: undefined, onEffortChange: undefined }));
    await openPicker();
    expect(list()).not.toBeNull();
    expect(panel()!.querySelector('[data-picker-zone="thinking"]')).toBeNull();
    expect(active()).toBe(search());
  });

  it("moves the rail's one tab stop with the arrows", async () => {
    await mount(baseProps());
    await openOnSearch();
    await act(async () => railItem("Codex").click());
    expect(rail().filter(item => item.tabIndex === 0).map(item => item.getAttribute("aria-label"))).toEqual(["Codex"]);
    await act(async () => railItem("Codex").focus());
    await press("ArrowUp");
    expect(lit()).toEqual(["Claude"]);
    expect(active()).toBe(railItem("Claude"));
    await press("Home");
    expect(lit()).toEqual(["Favorites"]);
    expect(panel()!.textContent).toContain("No favorites yet. Star a model to keep it here.");
    await press("End");
    expect(lit()).toEqual(["Codex"]);
    expect(panel()!.textContent).not.toContain("No favorites yet");
  });

  it.each(["Enter", "ArrowRight"])("goes from a rail mark into that provider's models with %s, and back with the left arrow", async key => {
    await mount(baseProps());
    await openOnSearch();
    await act(async () => railItem("Codex").click());
    await act(async () => railItem("Codex").focus());
    await press(key);
    expect(active()).toBe(row("GPT Luna"));
    await press("ArrowLeft");
    expect(active()).toBe(railItem("Codex"));
  });

  it("searches every provider, then returns to the one that was open", async () => {
    await mount(baseProps());
    await openOnSearch();
    await typeSearch("terra");
    expect(rows()).toEqual(["GPT Terra"]);
    expect(lit()).toEqual([]);
    await typeSearch("nothing like this");
    expect(panel()!.textContent).toContain("No models match this search.");
    await typeSearch("");
    expect(rows()).toEqual(["Claude Sonnet", "Claude Opus"]);
    expect(lit()).toEqual(["Claude"]);
  });

  it("marks the chat's model, and only it, with a check", async () => {
    await mount(baseProps());
    await openOnSearch();
    const checks = (name: string) => row(name).querySelectorAll(".lucide-check").length;
    expect(row("Claude Opus").getAttribute("aria-selected")).toBe("true");
    expect(checks("Claude Opus")).toBe(1);
    expect(row("Claude Sonnet").getAttribute("aria-selected")).toBe("false");
    expect(checks("Claude Sonnet")).toBe(0);
  });
});

describe("ChatModelControl keys", () => {
  it("cycles rail, search and slider with Tab, and back with Shift+Tab", async () => {
    await mount(baseProps());
    await openOnSearch();
    expect(active()).toBe(search());
    await press("Tab");
    expect(active()).toBe(slider());
    await press("Tab");
    expect(active()).toBe(railItem("Claude"));
    await press("Tab");
    expect(active()).toBe(search());
    await press("Tab", { shiftKey: true });
    expect(active()).toBe(railItem("Claude"));
    await press("Tab", { shiftKey: true });
    expect(active()).toBe(slider());
  });

  it("continues from a row reached with the arrows to the next stop", async () => {
    await mount(baseProps());
    await openOnSearch();
    await press("ArrowDown");
    expect(active()).toBe(row("Claude Opus"));
    await press("Tab");
    expect(active()).toBe(slider());
    await act(async () => row("Claude Opus").focus());
    await press("Tab", { shiftKey: true });
    expect(active()).toBe(search());
  });

  it("moves through rows with the arrows and picks with Enter", async () => {
    const onChange = vi.fn();
    await mount(baseProps({ onChange }));
    await openOnSearch();
    // From the search box the arrows land on the chat's own model first.
    await press("ArrowDown");
    expect(active()).toBe(row("Claude Opus"));
    await press("ArrowUp");
    expect(active()).toBe(row("Claude Sonnet"));
    await press("ArrowUp");
    expect(active()).toBe(search());
    await press("ArrowDown");
    await press("Home");
    const enter = await press("Enter");
    expect(enter.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("claude", "sonnet", null);
    expect(active()).toBe(slider());
  });

  it("picks the first match with Enter in the search box, and never lets Enter reach the composer form", async () => {
    const onChange = vi.fn();
    await mount(baseProps({ onChange }));
    await openOnSearch();
    const idle = await press("Enter");
    expect(idle.defaultPrevented).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    await typeSearch("luna");
    await press("Enter");
    expect(onChange).toHaveBeenCalledWith("codex", "gpt-luna", null);
  });

  it("closes from anywhere with one Escape and hands focus to the composer", async () => {
    await mount(baseProps());
    await openOnSearch();
    await press("ArrowDown");
    await press("Escape");
    expect(panel()).toBeNull();
    expect(active()?.getAttribute("aria-label")).toBe("Message Bridge");
  });

  it("returns focus to the pill outside a composer", async () => {
    await act(async () => root.render(<ChatModelControl {...baseProps()} placement="down" />));
    await openPicker();
    await press("Escape");
    expect(panel()).toBeNull();
    expect(active()).toBe(trigger());
  });

  it("closes a plain picker on pick and returns focus to the composer", async () => {
    const onChange = vi.fn();
    await mount(baseProps({ effort: undefined, onEffortChange: undefined, onChange }));
    await openPicker();
    await press("ArrowDown");
    await press("ArrowUp");
    await press("Enter");
    expect(onChange).toHaveBeenCalledWith("claude", "sonnet", null);
    expect(panel()).toBeNull();
    expect(active()?.getAttribute("aria-label")).toBe("Message Bridge");
  });
});

describe("ChatModelControl favorites", () => {
  const star = (label: string) => panel()!.querySelector<HTMLButtonElement>(`button[aria-label="Add ${label} to favorites"], button[aria-label="Remove ${label} from favorites"]`)!;
  const reopen = async (props: ChatModelControlProps) => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(props);
    await openOnSearch();
  };

  it("stars a model, opens on favorites the next time, and picks from there", async () => {
    const onChange = vi.fn();
    await mount(baseProps({ onChange }));
    await openOnSearch();
    await act(async () => railItem("Codex").click());
    await act(async () => star("GPT Luna").click());
    // The list does not jump away from the provider being looked at.
    expect(lit()).toEqual(["Codex"]);
    expect(star("GPT Luna").getAttribute("aria-pressed")).toBe("true");
    expect(JSON.parse(store.get(MODEL_FAVORITES_STORAGE_KEY)!)).toEqual([{ harness: "codex", model: "gpt-luna", account: null }]);

    await reopen(baseProps({ onChange }));
    expect(lit()).toEqual(["Favorites"]);
    // The chat's own model leads, starred or not.
    expect(rows()).toEqual(["Claude Opus", "GPT Luna"]);
    await act(async () => row("GPT Luna").click());
    expect(onChange).toHaveBeenCalledWith("codex", "gpt-luna", null);

    await reopen(baseProps({ onChange }));
    await act(async () => star("GPT Luna").click());
    expect(JSON.parse(store.get(MODEL_FAVORITES_STORAGE_KEY)!)).toEqual([]);
    expect(panel()!.textContent).toContain("No favorites yet");
  });

  it("keeps the account a model was starred under", async () => {
    const onChange = vi.fn();
    store.set(MODEL_FAVORITES_STORAGE_KEY, JSON.stringify([{ harness: "claude", model: "sonnet", account: "personal" }]));
    await mount(baseProps({ onChange, accounts: [{ harness: "claude", id: "personal", label: "Personal" }] }));
    await openOnSearch();
    expect(row("Claude Sonnet").textContent).toContain("Personal");
    await act(async () => row("Claude Sonnet").click());
    expect(onChange).toHaveBeenCalledWith("claude", "sonnet", "personal");
  });

  it("skips a favorite whose model or account is gone", async () => {
    store.set(MODEL_FAVORITES_STORAGE_KEY, JSON.stringify([
      { harness: "codex", model: "gpt-retired", account: null },
      { harness: "claude", model: "opus", account: "left-the-team" },
    ]));
    await mount(baseProps());
    await openOnSearch();
    expect(lit()).toEqual(["Claude"]);
    await act(async () => railItem("Favorites").click());
    expect(rows()).toEqual([]);
  });

  it("lists a favorite once in a search", async () => {
    store.set(MODEL_FAVORITES_STORAGE_KEY, JSON.stringify([{ harness: "claude", model: "sonnet", account: null }]));
    await mount(baseProps());
    await openOnSearch();
    await typeSearch("sonnet");
    expect(rows()).toEqual(["Claude Sonnet"]);
    expect(star("Claude Sonnet").getAttribute("aria-pressed")).toBe("true");
  });
});
