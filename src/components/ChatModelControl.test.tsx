// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanModelLabel, modelDisplayName } from "../modelLabels";
import { ChatModelControl } from "./ChatModelControl";
import { pickStop, readStops } from "./ui/levelSliderTestKit";
import type { AdapterDescriptor } from "../types";

let container: HTMLDivElement;
let root: Root;

const adapters: AdapterDescriptor[] = [
  {
    id: "codex", label: "Codex", available: true, authState: "signed_in", version: "test", capabilities: ["messages"], unavailableReason: null,
    models: [{ id: "gpt-balanced", label: "GPT Balanced", tier: "standard", defaultForTier: true }], defaultModel: "gpt-balanced",
  },
  {
    id: "opencode", label: "OpenCode", available: true, authState: "signed_in", version: "test", capabilities: ["messages"], unavailableReason: null,
    models: [{ id: "ox-alpha-free", label: "Ox Alpha Free (Unlimited)", tier: "fast", defaultForTier: true }], defaultModel: "ox-alpha-free",
  },
  {
    id: "cursor", label: "Cursor", available: true, authState: "signed_in", version: "test", capabilities: ["messages"], unavailableReason: null,
    models: [
      { id: "cursor/claude-opus-4.1", label: "Claude Opus 4.1", tier: "standard", defaultForTier: true },
      // Cursor reports its fallback entry with the variant brackets left empty.
      { id: "cursor/default", label: "default[]", tier: "fast", defaultForTier: false },
    ], defaultModel: "cursor/claude-opus-4.1",
  },
];

const claudeAdapters: AdapterDescriptor[] = [
  {
    id: "claude", label: "Claude", available: true, authState: "signed_in", version: "test", capabilities: ["messages", "reasoning"], unavailableReason: null,
    models: [
      { id: "haiku", label: "Claude Haiku", tier: "fast", defaultForTier: true },
      { id: "sonnet", label: "Claude Sonnet", tier: "standard", defaultForTier: true },
      { id: "fable-5", label: "Claude Fable 5", tier: "strong", defaultForTier: false },
      { id: "fable-5-1", label: "Claude Fable 5.1", tier: "strong", defaultForTier: true },
    ],
    defaultModel: "sonnet",
  },
];

// A live Claude catalog that reports per-model effort levels: sonnet takes a
// ladder, haiku has no effort knob at all.
const effortAwareAdapters: AdapterDescriptor[] = [
  {
    id: "claude", label: "Claude", available: true, authState: "signed_in", version: "test", capabilities: ["messages", "reasoning"], unavailableReason: null,
    models: [
      { id: "haiku", label: "Claude Haiku", tier: "fast", defaultForTier: true, supportedEffortLevels: [] },
      { id: "sonnet", label: "Claude Sonnet", tier: "standard", defaultForTier: true, supportedEffortLevels: ["low", "high", "xhigh"] },
      { id: "opus", label: "Claude Opus", tier: "strong", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    ],
    defaultModel: "sonnet",
  },
];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const trigger = () => container.querySelector<HTMLButtonElement>("button")!;
const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Choose a model"]')!;
const listbox = () => panel().querySelector<HTMLElement>('[role="listbox"]');
const openPicker = async () => { if (!panel()) await act(async () => trigger().click()); };
const showProvider = (id: string) => act(async () => panel().querySelector<HTMLButtonElement>(`[data-rail="${id}"]`)!.click());
const row = (name: string) => [...panel().querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(button => button.textContent?.includes(name))!;
const slider = () => panel().querySelector<HTMLElement>('[role="slider"]')!;
/** The level the slider rests on, or null for the provider's default. */
const level = () => { const text = slider().getAttribute("aria-valuetext"); return text === "Default" ? null : text; };
const pressOn = (target: Element) => act(async () => { target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })); });
const key = (target: Element, name: string) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

describe("ChatModelControl accounts", () => {
  const accounts = [{ harness: "claude" as const, id: "personal", label: "Personal" }, { harness: "codex" as const, id: "work", label: "Work" }];
  const groups = () => [...panel().querySelectorAll<HTMLElement>('[role="group"]')].map(group => group.getAttribute("aria-label"));
  const optionIn = (group: string, text: string) => [...panel().querySelectorAll<HTMLElement>(`[role="group"][aria-label="${group}"] button[role="option"]`)].find(button => button.textContent?.includes(text))!;

  it("offers each account as its own group and emits the account picked", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(<ChatModelControl adapters={[...claudeAdapters, adapters[0]]} accounts={accounts} harness="claude" model="sonnet" onChange={onChange} />));
    await act(async () => trigger().click());
    expect(groups()).toEqual(["Claude", "Claude · Personal"]);
    await showProvider("codex");
    expect(groups()).toEqual(["Codex", "Codex · Work"]);
    await showProvider("claude");
    expect(optionIn("Claude", "Sonnet").getAttribute("aria-selected")).toBe("true");
    expect(optionIn("Claude · Personal", "Sonnet").getAttribute("aria-selected")).toBe("false");
    await act(async () => optionIn("Claude · Personal", "Haiku").click());
    expect(onChange).toHaveBeenCalledWith("claude", "haiku", "personal");
  });

  it("marks the chat's account and names it on the pill", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(<ChatModelControl adapters={claudeAdapters} accounts={accounts} account="personal" harness="claude" model="sonnet" onChange={onChange} />));
    expect(trigger().textContent).toBe("Personal · Claude Sonnet");
    expect(trigger().getAttribute("aria-label")).toContain("Personal");
    await act(async () => trigger().click());
    expect(optionIn("Claude · Personal", "Sonnet").getAttribute("aria-selected")).toBe("true");
    expect(optionIn("Claude", "Sonnet").getAttribute("aria-selected")).toBe("false");
    await act(async () => optionIn("Claude", "Sonnet").click());
    expect(onChange).toHaveBeenCalledWith("claude", "sonnet", null);
  });

  it("keeps the account on the pill and the harness in its name", async () => {
    await act(async () => root.render(<ChatModelControl adapters={[...claudeAdapters, adapters[0]]} accounts={accounts} account="work" harness="codex" model="gpt-balanced" onChange={vi.fn()} />));
    expect(trigger().textContent).toBe("Work · GPT Balanced");
    expect(trigger().getAttribute("aria-label")).toBe("Chat model: Codex · Work GPT Balanced");
  });

  it("treats the harness id as the user's own login", async () => {
    await act(async () => root.render(<ChatModelControl adapters={claudeAdapters} accounts={accounts} account="claude" harness="claude" model="sonnet" onChange={vi.fn()} />));
    expect(trigger().textContent).not.toContain("Personal");
    await act(async () => trigger().click());
    expect(optionIn("Claude", "Sonnet").getAttribute("aria-selected")).toBe("true");
  });

  it("finds an account group by its name", async () => {
    await act(async () => root.render(<ChatModelControl adapters={claudeAdapters} accounts={accounts} harness="claude" model="sonnet" onChange={vi.fn()} />));
    await act(async () => trigger().click());
    const search = panel().querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "personal");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(groups()).toEqual(["Claude · Personal"]);
  });

  it("looks exactly as before with no accounts", async () => {
    await act(async () => root.render(<ChatModelControl adapters={claudeAdapters} harness="claude" model="sonnet" onChange={vi.fn()} />));
    await act(async () => trigger().click());
    expect(groups()).toEqual(["Claude"]);
  });
});

describe("ChatModelControl", () => {
  it("keeps distinct provider releases in the full catalogue", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(<ChatModelControl adapters={claudeAdapters} harness="claude" model="sonnet" onChange={onChange} />));
    await act(async () => trigger().click());
    expect(panel().textContent).toContain("Claude Fable 5");
    expect(panel().textContent).toContain("Claude Fable 5.1");
    const latest = [...panel().querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(button => button.textContent?.includes("5.1"))!;
    await act(async () => latest.click());
    expect(onChange).toHaveBeenCalledWith("claude", "fable-5-1", null);
  });

  it("renders a harness's models in catalog order", async () => {
    // The backend orders the catalog newest first; the picker must not re-sort
    // it by label or tier.
    const catalog: AdapterDescriptor[] = [{
      ...claudeAdapters[0],
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", tier: "strong", defaultForTier: true },
        { id: "claude-opus-4-6", label: "Opus 4.6", tier: "fast", defaultForTier: false },
        { id: "claude-haiku-4-5", label: "Haiku 4.5", tier: "fast", defaultForTier: true },
        { id: "claude-fable-5-2", label: "Fable 5.2", tier: "standard", defaultForTier: true },
        { id: "claude-fable-5-1", label: "Fable 5.1", tier: "strong", defaultForTier: false },
      ],
      defaultModel: "claude-fable-5-2",
    }];
    await act(async () => root.render(<ChatModelControl adapters={catalog} harness="claude" model="claude-fable-5-2" onChange={vi.fn()} />));
    await act(async () => trigger().click());
    const rows = [...panel().querySelectorAll<HTMLElement>('[role="group"][aria-label="Claude"] button[role="option"]')];
    const order = catalog[0].models.map(model => rows.findIndex(row => row.textContent?.includes(model.label)));
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it("refreshes provider catalogues from the picker", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    await act(async () => root.render(<ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" onChange={vi.fn()} onRefresh={onRefresh} />));
    await act(async () => trigger().click());
    const refresh = panel().querySelector<HTMLButtonElement>('button[aria-label="Refresh model catalogues"]')!;
    await act(async () => refresh.click());
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  // The mark beside the label names the harness, so the pill spends its room
  // on the model: "GPT Balanced", not "Codex · GPT Balanced".
  it("leaves the harness word off the pill and keeps it in the accessible name", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact onChange={vi.fn()} />,
    ));
    const label = trigger().querySelector<HTMLElement>(".text-ellipsis")!;
    expect(label.textContent).toBe("GPT Balanced");
    expect(trigger().getAttribute("aria-label")).toBe("Chat model: Codex GPT Balanced");
  });

  it("exposes the full, unpolluted label via title even while ellipsized", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact maxWidthClassName="max-w-[190px]" onChange={vi.fn()} />,
    ));
    expect(trigger().dataset.tip).toBe("Codex · GPT Balanced");
  });

  it("strips the trailing (Unlimited) suffix from the displayed label", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="opencode" model="ox-alpha-free" compact onChange={vi.fn()} />,
    ));
    expect(trigger().textContent).toContain("Ox Alpha Free");
    expect(trigger().textContent).not.toContain("Unlimited");
    expect(trigger().title).not.toContain("Unlimited");
  });

  // Cursor's catalog reported "default[]" and the pill rendered it verbatim:
  // "Cursor · default[]", which reads as a rendering bug rather than a name.
  it("strips a trailing empty bracket pair from the displayed label", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="cursor" model="cursor/default" compact onChange={vi.fn()} />,
    ));
    expect(trigger().textContent).toContain("default");
    expect(trigger().textContent).not.toContain("[");
    expect(trigger().dataset.tip).toBe("Cursor · default");
    expect(trigger().getAttribute("aria-label")).toBe("Chat model: Cursor default");
  });

  it("cleans the label in the picker rows too", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="cursor" model="cursor/default" compact onChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    const rows = [...panel().querySelectorAll("button")];
    expect(rows.some(row => row.textContent?.includes("default["))).toBe(false);
    const row = rows.find(button => button.textContent?.includes("default"))!;
    expect(row.textContent).toContain("default");
  });

  // The id is the wire value; only the rendered text is cleaned.
  it("emits the untouched model id for a cleaned label", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact onChange={onChange} />,
    ));
    await act(async () => trigger().click());
    await showProvider("cursor");
    await act(async () => row("default").click());
    expect(onChange).toHaveBeenCalledWith("cursor", "cursor/default", null);
  });

  it("opens the panel upward by default, where the composer sits at the bottom of the view", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact onChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    expect(panel().className).toContain("bottom-full");
    expect(panel().className).not.toContain("top-full");
  });

  it("opens the panel downward when placed in a top chrome row", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact placement="down" onChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    expect(panel().className).toContain("top-full");
    expect(panel().className).not.toContain("bottom-full");
  });

  it("drops the harness prefix when the model label already opens with it", async () => {
    const stuttering: AdapterDescriptor[] = [{
      id: "opencode", label: "OpenCode", available: true, authState: "signed_in", version: "test", capabilities: [], unavailableReason: null,
      models: [{ id: "oc-go-mimo", label: "OpenCode Go · MiMo V2.5", tier: "fast", defaultForTier: true }], defaultModel: "oc-go-mimo",
    }];
    await act(async () => root.render(
      <ChatModelControl adapters={stuttering} harness="opencode" model="oc-go-mimo" compact onChange={vi.fn()} />,
    ));
    expect(trigger().dataset.tip).toBe("OpenCode Go · MiMo V2.5");
    expect(trigger().title).not.toContain("OpenCode · OpenCode");
  });

  it("keeps the harness prefix when the model label does not carry it", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact onChange={vi.fn()} />,
    ));
    expect(trigger().dataset.tip).toBe("Codex · GPT Balanced");
  });

  it("opens the picker and calls onChange when a model is chosen", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact onChange={onChange} />,
    ));
    await act(async () => trigger().click());
    await showProvider("opencode");
    await act(async () => row("Ox Alpha Free").click());
    expect(onChange).toHaveBeenCalledWith("opencode", "ox-alpha-free", null);
  });

  it("derives Cursor from descriptors and returns its exact ACP model id", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(
      <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact onChange={onChange} />,
    ));
    await act(async () => trigger().click());
    await showProvider("cursor");
    await act(async () => row("Claude Opus 4.1").click());
    expect(onChange).toHaveBeenCalledWith("cursor", "cursor/claude-opus-4.1", null);
  });

  it("closes on a press outside, even one the page stops, and not on a press inside", async () => {
    const outside = document.createElement("div");
    outside.addEventListener("pointerdown", event => event.stopPropagation());
    document.body.append(outside);
    try {
      await act(async () => root.render(<ChatModelControl adapters={claudeAdapters} harness="claude" model="opus" onChange={vi.fn()} />));
      await openPicker();
      await pressOn(panel().querySelector("input")!);
      expect(panel()).not.toBeNull();
      await pressOn(outside);
      expect(panel()).toBeNull();
    } finally {
      outside.remove();
    }
  });

  it("toggles closed from its own pill instead of closing and reopening", async () => {
    await act(async () => root.render(<ChatModelControl adapters={claudeAdapters} harness="claude" model="opus" onChange={vi.fn()} />));
    await openPicker();
    await pressOn(trigger());
    await act(async () => trigger().click());
    expect(panel()).toBeNull();
  });

  it("closes when a press moves focus into an embedded page, not when the window loses focus", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    try {
      await act(async () => root.render(<ChatModelControl adapters={claudeAdapters} harness="claude" model="opus" onChange={vi.fn()} />));
      await openPicker();
      await act(async () => { window.dispatchEvent(new Event("blur")); });
      expect(panel()).not.toBeNull();
      await act(async () => { frame.focus(); window.dispatchEvent(new Event("blur")); });
      expect(panel()).toBeNull();
    } finally {
      frame.remove();
    }
  });

  it("closes an open picker on Escape without letting the key reach modal hosts", async () => {
    const hostEscape = vi.fn();
    window.addEventListener("keydown", hostEscape);
    try {
      await act(async () => root.render(
        <ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" compact onChange={vi.fn()} />,
      ));
      await act(async () => trigger().click());
      expect(panel()).toBeTruthy();
      await act(async () => { trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(panel()).toBeNull();
      expect(hostEscape).not.toHaveBeenCalled();
      await act(async () => { trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(hostEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", hostEscape);
    }
  });

  it("keeps internal routing tiers out of the model picker", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={claudeAdapters} harness="claude" model="sonnet" onChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    expect(panel().querySelector('[data-tier]')).toBeNull();
    expect(panel().textContent).not.toMatch(/strong|standard|fast/i);
  });

  it("rests the slider on the current effort and names it", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" />,
    ));
    await act(async () => trigger().click());
    expect(level()).toBe("High");
    expect(panel().querySelector('[data-testid="effort-title"]')!.textContent).toBe("High");
    expect(panel().querySelector('[data-testid="effort-caption"]')!.textContent).toBe("Thinking");
  });

  it("omits the slider when effort is null and no setter is wired", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={claudeAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort={null} />,
    ));
    await act(async () => trigger().click());
    expect(panel().querySelector('[data-testid="effort-control"]')).toBeNull();
  });

  it("offers only the selected model's effort levels when the catalog reports them", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    // Sonnet advertises low/high/xhigh — medium is not offered.
    expect(await readStops(slider())).toEqual(["Low", "High", "Extra"]);
  });

  it("shows the wider ladder, including Max, for a model that supports it", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    expect(await readStops(slider())).toEqual(["Low", "Medium", "High", "Extra", "Max"]);
  });

  it("hides the effort control for a model with no effort support", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="haiku" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    expect(panel().querySelector('[data-testid="effort-control"]')).toBeNull();
  });

  it("does not invent effort levels when discovery has no capability data", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={claudeAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    expect(panel().querySelector('[data-testid="effort-control"]')).toBeNull();
  });

  it("changes effort from the slider, never from the model rows", async () => {
    const onEffortChange = vi.fn();
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={onEffortChange} />,
    ));
    await openPicker();
    expect(listbox()!.textContent).not.toContain("High");
    await pickStop(slider(), 0);
    expect(onEffortChange).toHaveBeenCalledWith("low");
  });
});

describe("ChatModelControl pill effort", () => {
  const pillEffort = () => trigger().querySelector<HTMLElement>("[data-pill-effort]");

  it("names the chat's effort beside the model", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    expect(trigger().textContent).toBe("Claude Sonnet High");
    expect(trigger().getAttribute("aria-label")).toBe("Chat model: Claude Claude Sonnet, High thinking");
    // The tooltip carries the whole label, effort included, while the pill is ellipsized.
    expect(trigger().dataset.tip).toBe("Claude Sonnet · High");
  });

  // Contract: testing/fix-composer-zoom-overlap-1565.md §Labels collapse in tiers.
  it("drops the effort from the pill in the narrowest composer, never from its name", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    expect(pillEffort()!.className.split(/\s+/)).toContain("@max-sm/composer:hidden");
    expect(pillEffort()!.closest("button")!.querySelector(".lucide-chevron-down")!.getAttribute("class")).toContain("@max-sm/composer:hidden");
    expect(trigger().getAttribute("aria-label")).toBe("Chat model: Claude Claude Sonnet, High thinking");
  });

  it("names a read-only effort too, on a surface with no setter", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={vi.fn()} effort="xhigh" />,
    ));
    expect(trigger().textContent).toBe("Claude Opus Extra");
  });

  it("keeps the effort outside the truncating label, so a narrow pill cuts the model first", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={[...effortAwareAdapters, adapters[0]]} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    const effort = pillEffort()!;
    expect(effort.textContent).toBe(" High");
    expect(effort.className.split(/\s+/)).toContain("shrink-0");
    expect(effort.closest(".text-ellipsis")).toBeNull();
  });

  it("names nothing when the chat runs on the provider's own default", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort={null} onEffortChange={vi.fn()} />,
    ));
    expect(pillEffort()).toBeNull();
    expect(trigger().textContent).toBe("Claude Sonnet");
    expect(trigger().getAttribute("aria-label")).toBe("Chat model: Claude Claude Sonnet");
  });

  it("names nothing for a level the model's ladder does not offer", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="medium" onEffortChange={vi.fn()} />,
    ));
    expect(pillEffort()).toBeNull();
  });

  it("names nothing for a model with no effort support or no catalog data", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="haiku" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    expect(pillEffort()).toBeNull();
    await act(async () => root.render(
      <ChatModelControl adapters={claudeAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    expect(pillEffort()).toBeNull();
  });

  it("follows a level picked in the open picker before the host confirms it", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    await pickStop(slider(), 0);
    expect(pillEffort()!.textContent).toBe(" Low");
  });

  it("drops a level the newly picked model cannot take", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={vi.fn()} effort="medium" onEffortChange={vi.fn()} />,
    ));
    expect(pillEffort()!.textContent).toBe(" Medium");
    await openPicker();
    await act(async () => row("Sonnet").click());
    // Sonnet's ladder has no medium, so the switch will not carry it over.
    expect(trigger().textContent).toBe("Claude Sonnet");
  });
});

describe("modelDisplayName", () => {
  it("strips a trailing (Unlimited) suffix case-insensitively", () => {
    expect(modelDisplayName(adapters, "opencode", "ox-alpha-free")).toBe("Ox Alpha Free");
  });

  it("strips a trailing empty bracket pair", () => {
    expect(modelDisplayName(adapters, "cursor", "cursor/default")).toBe("default");
  });

  it("falls back to Automatic when no model is configured", () => {
    expect(modelDisplayName(adapters, "codex", null)).toBe("Automatic");
  });
});

describe("cleanModelLabel", () => {
  it("strips an empty bracket pair however the vendor spaced it", () => {
    expect(cleanModelLabel("default[]")).toBe("default");
    expect(cleanModelLabel("default []")).toBe("default");
    expect(cleanModelLabel("default[ ]")).toBe("default");
    expect(cleanModelLabel("default [ ] ")).toBe("default");
  });

  it("strips the (Unlimited) plan marker, alone or beside empty brackets", () => {
    expect(cleanModelLabel("Ox Alpha Free (Unlimited)")).toBe("Ox Alpha Free");
    expect(cleanModelLabel("Ox Alpha Free (unlimited) []")).toBe("Ox Alpha Free");
  });

  it("leaves every other label exactly as the catalog reported it", () => {
    expect(cleanModelLabel("Claude Opus 4.1")).toBe("Claude Opus 4.1");
    expect(cleanModelLabel("OpenCode Go · MiMo V2.5")).toBe("OpenCode Go · MiMo V2.5");
    // Only an empty pair is noise; a bracket that names something stays.
    expect(cleanModelLabel("Sonnet [thinking]")).toBe("Sonnet [thinking]");
  });
  it("uses the provider default model for automatic thinking capabilities", async () => {
    await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model={null} onChange={vi.fn()} onEffortChange={vi.fn()} />));
    await act(async () => trigger().click());
    expect(trigger().textContent).toContain("Sonnet");
    expect(await readStops(slider())).toEqual(["Low", "High", "Extra"]);
  });

  it("does not borrow another model's capabilities for a stale model", async () => {
    await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="retired" onChange={vi.fn()} onEffortChange={vi.fn()} />));
    await act(async () => trigger().click());
    expect(panel().querySelector('[data-testid="effort-control"]')).toBeNull();
  });

  it("closes an open picker when a turn disables changes", async () => {
    const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "sonnet", onChange: vi.fn(), onEffortChange: vi.fn() };
    await act(async () => root.render(<ChatModelControl {...props} />));
    await act(async () => trigger().click());
    await act(async () => root.render(<ChatModelControl {...props} disabled />));
    expect(panel()).toBeNull();
  });

  it.each([false, true])("handles refresh failure without an unhandled rejection (sync=%s)", async sync => {
    const onRefresh = () => { if (sync) throw new Error("offline"); return Promise.reject(new Error("offline")); };
    await act(async () => root.render(<ChatModelControl adapters={adapters} harness="codex" model="gpt-balanced" onChange={vi.fn()} onRefresh={onRefresh} />));
    await act(async () => trigger().click());
    const refresh = panel().querySelector<HTMLButtonElement>('[aria-label="Refresh model catalogues"]')!;
    await act(async () => refresh.click());
    expect(panel().querySelector('[role="alert"]')?.textContent).toContain("Could not refresh");
    expect(refresh.disabled).toBe(false);
  });

});

// The slider: a click, a drag or an arrow key picks a level.
describe("ChatModelControl effort control", () => {
  const codexAdapters: AdapterDescriptor[] = [
    {
      id: "codex", label: "Codex", available: true, authState: "signed_in", version: "test", capabilities: ["messages", "reasoning"], unavailableReason: null,
      models: [{ id: "gpt-luna", label: "GPT Luna", tier: "strong", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] }],
      defaultModel: "gpt-luna",
    },
  ];
  // jsdom here has an opaque origin and no storage; favorites are read from
  // localStorage during render, so give it a minimal stub.
  const store = new Map<string, string>();
  let original: PropertyDescriptor | undefined;
  beforeEach(() => {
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
  });
  afterEach(() => {
    store.clear();
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  describe("levels", () => {
    it("picks a level in one click, shows it at once, and steps with the keyboard", async () => {
      const onEffortChange = vi.fn();
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={vi.fn()} effort="high" onEffortChange={onEffortChange} />));
      await act(async () => trigger().click());
      expect(slider().getAttribute("aria-label")).toBe("Thinking");
      expect(document.activeElement).toBe(slider());
      expect(level()).toBe("High");
      await pickStop(slider(), 4);
      expect(onEffortChange).toHaveBeenLastCalledWith("max");
      expect(level()).toBe("Max");
      await key(slider(), "ArrowLeft");
      expect(onEffortChange).toHaveBeenLastCalledWith("xhigh");
      await key(slider(), "Home");
      expect(onEffortChange).toHaveBeenLastCalledWith("low");
      await key(slider(), "End");
      expect(onEffortChange).toHaveBeenLastCalledWith("max");
      // Clicking the level already set sends nothing.
      onEffortChange.mockClear();
      await pickStop(slider(), 4);
      expect(onEffortChange).not.toHaveBeenCalled();
    });

    it("says what the top level costs, and only there", async () => {
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "opus", onChange: vi.fn(), onEffortChange: vi.fn() };
      const caption = () => panel().querySelector('[data-testid="effort-caption"]')!.textContent;
      await act(async () => root.render(<ChatModelControl {...props} effort="xhigh" />));
      await act(async () => trigger().click());
      expect(caption()).toBe("Thinking");
      await act(async () => root.render(<ChatModelControl {...props} effort="max" />));
      expect(caption()).toBe("Uses your limits faster");
    });

    it("puts Codex's six levels on one slider", async () => {
      await act(async () => root.render(<ChatModelControl adapters={codexAdapters} harness="codex" model="gpt-luna" onChange={vi.fn()} effort="ultra" onEffortChange={vi.fn()} />));
      await act(async () => trigger().click());
      expect(level()).toBe("Ultra");
      expect(await readStops(slider())).toEqual(["Low", "Medium", "High", "Extra", "Max", "Ultra"]);
    });

    it("rests on no level while the session has no effort yet, and says it is the default", async () => {
      const onEffortChange = vi.fn();
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={vi.fn()} effort={null} onEffortChange={onEffortChange} />));
      await act(async () => trigger().click());
      expect(level()).toBeNull();
      expect(panel().querySelector('[data-testid="effort-title"]')!.textContent).toBe("Default");
      await key(slider(), "ArrowRight");
      expect(onEffortChange).toHaveBeenLastCalledWith("low");
    });

    it("stays open on a model pick, checks it at once, and swaps to its ladder", async () => {
      const onChange = vi.fn();
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={onChange} effort="high" onEffortChange={vi.fn()} />));
      await openPicker();
      await act(async () => row("Opus").click());
      expect(onChange).toHaveBeenCalledWith("claude", "opus", null);
      // Before the host has confirmed anything: the new model is checked and the
      // slider, now its five-step ladder, has focus.
      expect(document.activeElement).toBe(slider());
      expect(row("Opus").getAttribute("aria-selected")).toBe("true");
      // high is on Opus's ladder too, so the session's level carries over.
      expect(level()).toBe("High");
      expect(await readStops(slider())).toEqual(["Low", "Medium", "High", "Extra", "Max"]);
    });

    it("queues a level chosen while the host is still switching and sends it once the switch settles", async () => {
      const onEffortChange = vi.fn();
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "sonnet", onChange: vi.fn(), effort: "high", onEffortChange };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      await act(async () => row("Opus").click());
      // The live session goes busy while the provider restarts. The effort
      // control stays live regardless…
      await act(async () => root.render(<ChatModelControl {...props} disabled />));
      expect(panel()).not.toBeNull();
      expect(slider().getAttribute("aria-disabled")).toBeNull();
      // …a level picked now is shown at once but not sent yet…
      await pickStop(slider(), 4);
      expect(onEffortChange).not.toHaveBeenCalled();
      expect(level()).toBe("Max");
      // …and goes out exactly once when the switch settles.
      await act(async () => root.render(<ChatModelControl {...props} model="opus" />));
      expect(onEffortChange).toHaveBeenCalledTimes(1);
      expect(onEffortChange).toHaveBeenCalledWith("max");
      expect(panel()).not.toBeNull();
    });

    it("sends a queued level after the popover was closed mid-switch", async () => {
      const onEffortChange = vi.fn();
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "sonnet", onChange: vi.fn(), effort: "high", onEffortChange };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      await act(async () => row("Opus").click());
      await act(async () => root.render(<ChatModelControl {...props} disabled />));
      await pickStop(slider(), 4);
      // "I'm done": dismiss while the provider is still restarting.
      await pressOn(document.body);
      expect(panel()).toBeNull();
      expect(onEffortChange).not.toHaveBeenCalled();
      await act(async () => root.render(<ChatModelControl {...props} model="opus" />));
      expect(onEffortChange).toHaveBeenCalledTimes(1);
      expect(onEffortChange).toHaveBeenCalledWith("max");
    });

    it("keeps showing a sent level, live, until the host confirms it", async () => {
      const onEffortChange = vi.fn();
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "opus", onChange: vi.fn(), effort: "high", onEffortChange };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await act(async () => trigger().click());
      await pickStop(slider(), 4);
      expect(onEffortChange).toHaveBeenCalledWith("max");
      // The host goes busy for the effort round-trip; the prop is still stale.
      await act(async () => root.render(<ChatModelControl {...props} disabled />));
      expect(level()).toBe("Max");
      expect(slider().getAttribute("aria-disabled")).toBeNull();
      await act(async () => root.render(<ChatModelControl {...props} effort="max" />));
      expect(level()).toBe("Max");
    });

    it("reverts to the host's level when it settles without adopting the sent one", async () => {
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "opus", onChange: vi.fn(), effort: "high", onEffortChange: vi.fn() };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await act(async () => trigger().click());
      await pickStop(slider(), 4);
      await act(async () => root.render(<ChatModelControl {...props} disabled />));
      await act(async () => root.render(<ChatModelControl {...props} />));
      expect(level()).toBe("High");
    });

    it("drops the queue and the highlight when the switch fails", async () => {
      const onEffortChange = vi.fn();
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "sonnet", onChange: vi.fn(), effort: "high", onEffortChange };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      await act(async () => row("Opus").click());
      await act(async () => root.render(<ChatModelControl {...props} disabled />));
      await pickStop(slider(), 4);
      // The host settles still on Sonnet: the switch did not happen.
      await act(async () => root.render(<ChatModelControl {...props} />));
      expect(onEffortChange).not.toHaveBeenCalled();
      expect(row("Sonnet").getAttribute("aria-selected")).toBe("true");
      expect(await readStops(slider())).toEqual(["Low", "High", "Extra"]);
      expect(level()).toBe("High");
    });

    it("ignores a second pick while its own switch is in flight", async () => {
      const onChange = vi.fn();
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "sonnet", onChange, effort: "high", onEffortChange: vi.fn() };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      await act(async () => row("Opus").click());
      await act(async () => root.render(<ChatModelControl {...props} disabled />));
      expect(panel().querySelector('[role="listbox"]')!.getAttribute("aria-busy")).toBe("true");
      await act(async () => row("Haiku").click());
      expect(onChange).toHaveBeenCalledTimes(1);
      // Once settled, picking is possible again.
      await act(async () => root.render(<ChatModelControl {...props} model="opus" />));
      await act(async () => row("Haiku").click());
      expect(onChange).toHaveBeenCalledTimes(2);
    });

    it("stays in flight when the host confirms the model before clearing busy", async () => {
      const onChange = vi.fn();
      const onEffortChange = vi.fn();
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "sonnet", onChange, effort: "high", onEffortChange };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      await act(async () => row("Opus").click());
      // The host confirms the new model while still busy with the restart.
      await act(async () => root.render(<ChatModelControl {...props} model="opus" disabled />));
      expect(row("Opus").getAttribute("aria-selected")).toBe("true");
      // Still our request: a second pick is still blocked…
      await act(async () => row("Haiku").click());
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(panel().querySelector('[role="listbox"]')!.getAttribute("aria-busy")).toBe("true");
      // …and the effort control is still live, queueing for the settle.
      expect(slider().getAttribute("aria-disabled")).toBeNull();
      await pickStop(slider(), 4);
      expect(onEffortChange).not.toHaveBeenCalled();
      await act(async () => root.render(<ChatModelControl {...props} model="opus" />));
      expect(onEffortChange).toHaveBeenCalledTimes(1);
      expect(onEffortChange).toHaveBeenCalledWith("max");
    });

    it("does not mistake a later turn for its own request after a pick that never went busy", async () => {
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "sonnet", onChange: vi.fn(), effort: "high", onEffortChange: vi.fn() };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      await act(async () => row("Opus").click());
      // A draft host applies the pick at once, with no busy window.
      await act(async () => root.render(<ChatModelControl {...props} model="opus" />));
      expect(panel()).not.toBeNull();
      // A turn starting later is not ours: the popover closes.
      await act(async () => root.render(<ChatModelControl {...props} model="opus" disabled />));
      expect(panel()).toBeNull();
    });

    it("forgets anything in flight when a turn, not the picker, disables it", async () => {
      const onEffortChange = vi.fn();
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "opus", onChange: vi.fn(), effort: "high", onEffortChange };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await act(async () => trigger().click());
      // Nothing of ours is in flight when the turn starts, so it closes…
      await act(async () => root.render(<ChatModelControl {...props} disabled />));
      expect(panel()).toBeNull();
      // …and settling afterwards sends nothing.
      await act(async () => root.render(<ChatModelControl {...props} />));
      expect(onEffortChange).not.toHaveBeenCalled();
    });

    it("still closes on pick for a plain surface that does not do effort", async () => {
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="sonnet" onChange={vi.fn()} />));
      await openPicker();
      await act(async () => row("Opus").click());
      expect(panel()).toBeNull();
    });

    it("stays inert without a setter but still shows the level", async () => {
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={vi.fn()} effort="max" />));
      await act(async () => trigger().click());
      expect(level()).toBe("Max");
      expect(slider().getAttribute("aria-readonly")).toBe("true");
      await key(slider(), "ArrowLeft");
      await pickStop(slider(), 0);
      expect(level()).toBe("Max");
    });
  });

  describe("fit to the window", () => {
    const box = (top: number, height = 28) => ({ top, bottom: top + height, left: 0, right: 200, width: 200, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

    const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "opus", onChange: vi.fn(), effort: "high", onEffortChange: vi.fn() };
    const listHeight = () => panel().querySelector<HTMLElement>('[data-testid="model-list"]')!.style.height;
    const thinking = () => panel().querySelector('[data-picker-zone="thinking"]');

    it("flips down when the pill sits too close to the top", async () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(box(100));
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      expect(panel().className).toContain("top-full");
      expect(listHeight()).toBe("296px");
    });

    it("stays up and shortens the list when the room above is between the bounds", async () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(box(340));
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      expect(panel().className).toContain("bottom-full");
      expect(listHeight()).toBe("219px");
      expect(thinking()).not.toBeNull();
    });

    // The room above the pill on the new chat screen of a 900px window.
    it("stays up on the new chat screen, where there is more room below", async () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(box(294));
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      expect(panel().className).toContain("bottom-full");
      expect(listHeight()).toBe("173px");
    });

    it("shortens the list in a short clipping pane, down to two rows, and keeps the slider", async () => {
      let paneTop = 44;
      container.style.overflowY = "hidden";
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        return this === container ? box(paneTop, 400 - paneTop) : box(300);
      });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 400 });
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      expect(listHeight()).toBe("135px");
      expect(thinking()).not.toBeNull();
      paneTop = 140;
      await act(async () => window.dispatchEvent(new Event("resize")));
      expect(panel().className).toContain("bottom-full");
      expect(listHeight()).toBe("116px");
      expect(thinking()).not.toBeNull();
    });

    it("leaves the defaults alone when the trigger has no box", async () => {
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      expect(panel().className).toContain("bottom-full");
      expect(panel().getAttribute("style")).toBeNull();
      expect(listHeight()).toBe("296px");
    });

    it("shifts back inside the window when the pill sits near the right edge", async () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        top: 450, bottom: 478, left: 260, right: 410, width: 150, height: 28, x: 260, y: 450, toJSON: () => ({}),
      } as DOMRect);
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 420 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      await act(async () => root.render(<ChatModelControl {...props} />));
      await act(async () => trigger().click());
      // A 320px picker with a 12px margin starts at 88, which is 172 left of the pill.
      expect(panel().style.left).toBe("-172px");
    });

    it("runs past the pill's right edge when a narrow window leaves no room on its left", async () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        top: 450, bottom: 478, left: 160, right: 300, width: 140, height: 28, x: 160, y: 450, toJSON: () => ({}),
      } as DOMRect);
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      await act(async () => root.render(<div data-composer-frame=""><ChatModelControl {...props} /></div>));
      await act(async () => trigger().click());
      // A 320px picker held 12px from the left edge ends at 332, 32 past the pill.
      expect(panel().style.right).toBe("-32px");
    });

    // Ending at the pill, the picker is a short reach from it and never gets
    // to the panel that floats over the right side of a chat.
    it("ends at the pill's right edge and sits right above it, over the composer", async () => {
      const rect = (top: number, bottom: number, left: number, right: number) => ({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute("data-composer-frame") ? rect(600, 700, 100, 760) : rect(660, 688, 600, 740);
      });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      await act(async () => root.render(<div data-composer-frame=""><ChatModelControl {...props} /></div>));
      await act(async () => trigger().click());
      expect(panel().style.right).toBe("0px");
      expect(panel().style.left).toBe("auto");
      expect(panel().style.bottom).toBe("");
      expect(panel().className).toContain("bottom-full");
    });
  });

  describe("across a model switch", () => {
    it("stays open across a model switch, with the slider live", async () => {
      const onChange = vi.fn();
      const onEffortChange = vi.fn();
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={onChange} effort="high" onEffortChange={onEffortChange} />));
      await openPicker();
      await pickStop(slider(), 4);
      expect(onEffortChange).toHaveBeenLastCalledWith("max");
      await act(async () => row("Sonnet").click());
      expect(onChange).toHaveBeenCalledWith("claude", "sonnet", null);
      expect(panel()).not.toBeNull();
      expect(slider().getAttribute("aria-disabled")).toBeNull();
    });

    it("rides through the disabled flip its own model switch causes, but still closes for a turn", async () => {
      const props = { adapters: effortAwareAdapters, harness: "claude" as const, model: "opus", onChange: vi.fn(), effort: "high", onEffortChange: vi.fn() };
      await act(async () => root.render(<ChatModelControl {...props} />));
      await openPicker();
      await act(async () => row("Sonnet").click());
      // The live session goes busy while the provider restarts…
      await act(async () => root.render(<ChatModelControl {...props} model="sonnet" disabled />));
      expect(panel()).not.toBeNull();
      // …and the popover is editable again once it settles.
      await act(async () => root.render(<ChatModelControl {...props} model="sonnet" />));
      expect(panel()).not.toBeNull();
      expect(slider().getAttribute("aria-disabled")).toBeNull();
      // A disable that is not our switch — a turn starting — still closes it.
      await act(async () => root.render(<ChatModelControl {...props} model="sonnet" disabled />));
      expect(panel()).toBeNull();
    });

    it("opens on the search box for a model with no levels, and says so under the list", async () => {
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="haiku" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />));
      await act(async () => trigger().click());
      expect(listbox()).not.toBeNull();
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Search models");
      expect(slider()).toBeNull();
      expect(panel().textContent).toContain("No thinking levels");
      await key(document.activeElement!, "Escape");
      expect(panel()).toBeNull();
    });

    it("stays open on a pick with no levels to set, so another can be tried", async () => {
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />));
      await openPicker();
      await act(async () => row("Haiku").click());
      expect(panel().textContent).toContain("No thinking levels");
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Search models");
    });

    it("has no thinking section on a surface that does not do effort", async () => {
      await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="opus" onChange={vi.fn()} />));
      await act(async () => trigger().click());
      expect(panel().querySelector('[data-picker-zone="thinking"]')).toBeNull();
    });
  });

  describe("Codex", () => {
    const codexLadder = ["low", "medium", "high", "xhigh", "max", "ultra"];
    const codexThinking: AdapterDescriptor[] = [
      {
        id: "codex", label: "Codex", available: true, authState: "signed_in", version: "test", capabilities: ["messages", "reasoning"], unavailableReason: null,
        models: [
          { id: "gpt-5.6-sol", label: "GPT Sol", tier: "strong", defaultForTier: true, supportedEffortLevels: codexLadder },
          { id: "gpt-spark", label: "GPT Spark", tier: "fast", defaultForTier: true, supportedEffortLevels: [] },
        ],
        defaultModel: "gpt-5.6-sol",
      },
    ];

    it("changes effort for a Codex model that advertises a ladder", async () => {
      const onEffortChange = vi.fn();
      await act(async () => root.render(<ChatModelControl adapters={codexThinking} harness="codex" model="gpt-5.6-sol" onChange={vi.fn()} effort="high" onEffortChange={onEffortChange} />));
      await openPicker();
      expect(await readStops(slider())).toEqual(["Low", "Medium", "High", "Extra", "Max", "Ultra"]);
      await pickStop(slider(), 5);
      expect(onEffortChange).toHaveBeenCalledWith("ultra");
      expect(panel().textContent).toContain("Switching restarts the session, keeps history.");
    });

    it("has no slider when a Codex model advertises no levels", async () => {
      await act(async () => root.render(<ChatModelControl adapters={codexThinking} harness="codex" model="gpt-spark" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />));
      await act(async () => trigger().click());
      expect(slider()).toBeNull();
      expect(panel().textContent).toContain("No thinking levels");
    });

    it("keeps Claude's own ladder when Codex is also in the catalog", async () => {
      const mixed = [...codexThinking, ...effortAwareAdapters];
      await act(async () => root.render(<ChatModelControl adapters={mixed} harness="claude" model="sonnet" onChange={vi.fn()} effort="high" onEffortChange={vi.fn()} />));
      await act(async () => trigger().click());
      expect(await readStops(slider())).toEqual(["Low", "High", "Extra"]);
    });
  });
});

// A new chat's model is resolved by the host, so the first frames have no model
// and no catalog entry. The pill must not name a guess it is about to replace.
describe("ChatModelControl while the host resolves the model", () => {
  const discovering: AdapterDescriptor[] = [{
    id: "opencode", label: "OpenCode", available: true, authState: "signed_in", version: "test", capabilities: ["messages"], unavailableReason: null,
    models: [], defaultModel: null,
  }];

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("TestChatModelControl_ShowsLoadingStateAfterGracePeriod", async () => {
    await act(async () => root.render(<ChatModelControl adapters={discovering} harness="opencode" model={null} loading onChange={vi.fn()} />));
    expect(trigger().textContent).not.toContain("Loading models");
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(trigger().dataset.tip).toBe("Loading models");
    expect(trigger().textContent).toBe("");
    expect(trigger().getAttribute("aria-busy")).toBe("true");
    expect(trigger().getAttribute("aria-label")).toBe("Chat model: loading");
  });

  it("TestChatModelControl_NoLoadingFlashBeforeGracePeriod", async () => {
    await act(async () => root.render(<ChatModelControl adapters={discovering} harness="opencode" model={null} loading onChange={vi.fn()} />));
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(trigger().textContent).not.toContain("Loading models");
    expect(trigger().getAttribute("aria-busy")).toBeNull();
  });

  it("TestChatModelControl_ShowsKnownLabelInsteadOfLoading", async () => {
    await act(async () => root.render(<ChatModelControl adapters={discovering} harness="opencode" model="opencode-go/kimi" knownLabel="Kimi K2.5" loading onChange={vi.fn()} />));
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(trigger().textContent).toBe("Kimi K2.5");
    expect(trigger().textContent).not.toContain("Loading models");
    expect(trigger().getAttribute("aria-busy")).toBeNull();
  });

  it("TestChatModelControl_LoadingPickerHasNoFakeDefaultRow", async () => {
    await act(async () => root.render(<ChatModelControl adapters={discovering} harness="opencode" model={null} loading onChange={vi.fn()} />));
    await act(async () => { vi.advanceTimersByTime(600); });
    await act(async () => trigger().click());
    expect(panel().querySelector('[role="status"][aria-label="Loading models"]')).not.toBeNull();
    expect(panel().querySelector('[role="option"]')).toBeNull();
    expect(panel().textContent).not.toContain("Default");
  });
});

describe("ChatModelControl speed", () => {
  // Live catalogs: Claude Opus lists fast mode; Codex lists `priority` as Fast
  // and, where offered, Ultrafast. Sonnet lists nothing faster.
  const speedAdapters: AdapterDescriptor[] = [
    {
      id: "claude", label: "Claude", available: true, authState: "signed_in", version: "test", capabilities: ["messages"], unavailableReason: null,
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", tier: "strong", defaultForTier: true, supportedEffortLevels: ["high", "xhigh", "max", "ultracode"], speedTiers: [{ id: "fast", label: "Fast", description: "Faster output on the same model" }] },
        { id: "claude-sonnet-5-5", label: "Sonnet 5.5", tier: "standard", defaultForTier: true, supportedEffortLevels: ["high"] },
      ],
      defaultModel: "claude-sonnet-5-5",
    },
    {
      id: "codex", label: "Codex", available: true, authState: "signed_in", version: "test", capabilities: ["messages"], unavailableReason: null,
      models: [{ id: "gpt-6-astra", label: "GPT-6 Astra", tier: "strong", defaultForTier: true, speedTiers: [{ id: "priority", label: "Fast" }, { id: "ultrafast", label: "Ultrafast" }] }],
      defaultModel: "gpt-6-astra",
    },
  ];
  const speedItems = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Speed"] [role="menuitemradio"]')];
  const bolt = () => panel().querySelector<HTMLButtonElement>('button[aria-label="Fast speed"], button[aria-label^="Speed:"]');

  it("offers standard plus each listed tier and emits the tier id", async () => {
    const onSpeedChange = vi.fn();
    await act(async () => root.render(
      <ChatModelControl adapters={speedAdapters} harness="codex" model="gpt-6-astra" compact onChange={vi.fn()} speed={null} onSpeedChange={onSpeedChange} />,
    ));
    await act(async () => trigger().click());
    expect(bolt()!.getAttribute("aria-label")).toBe("Speed: Standard");
    await act(async () => bolt()!.click());
    expect(speedItems().map(item => item.textContent)).toEqual(["Standard", "Fast", "Ultrafast"]);
    expect(speedItems().find(item => item.getAttribute("aria-checked") === "true")?.textContent).toBe("Standard");
    await pressOn(speedItems()[0]);
    expect(panel()).not.toBeNull();
    await act(async () => speedItems().find(item => item.textContent === "Ultrafast")!.click());
    expect(onSpeedChange).toHaveBeenCalledWith("ultrafast");
  });

  it("marks Claude fast mode and goes back to standard explicitly", async () => {
    const onSpeedChange = vi.fn();
    await act(async () => root.render(
      <ChatModelControl adapters={speedAdapters} harness="claude" model="claude-opus-5-5" compact onChange={vi.fn()} speed="fast" onSpeedChange={onSpeedChange} />,
    ));
    await act(async () => trigger().click());
    expect(bolt()!.getAttribute("aria-pressed")).toBe("true");
    expect(bolt()!.dataset.tip).toBe("Fast. Faster output on the same model");
    await act(async () => bolt()!.click());
    expect(onSpeedChange).toHaveBeenCalledWith("standard");
  });

  it("shows nothing for a model without faster tiers or a surface that cannot change speed", async () => {
    await act(async () => root.render(
      <ChatModelControl adapters={speedAdapters} harness="claude" model="claude-sonnet-5-5" compact onChange={vi.fn()} speed={null} onSpeedChange={vi.fn()} />,
    ));
    await act(async () => trigger().click());
    expect(bolt()).toBeNull();
    await act(async () => root.render(
      <ChatModelControl adapters={speedAdapters} harness="claude" model="claude-opus-5-5" compact onChange={vi.fn()} speed="fast" />,
    ));
    expect(bolt()).toBeNull();
  });
});

describe("ChatModelControl with an agent that cannot start", () => {
  const old = "Codex codex-cli 0.147.0 is incompatible with Bridge. Upgrade to Codex 0.153.4 or newer.";
  const reasonLine = (id: string) => container.querySelector(`[data-testid="model-picker-reason-${id}"]`);

  const rows: [string, AdapterDescriptor, string][] = [
    ["with models and a reason", { ...adapters[0], available: false, unavailableReason: old }, old],
    ["with no models", { ...adapters[0], available: false, unavailableReason: old, models: [], defaultModel: undefined }, old],
    ["with no reason", { ...adapters[0], available: false, unavailableReason: null }, "Not available yet."],
  ];
  it.each(rows)("keeps Codex under setup %s", async (_case, codex, expected) => {
    const onSetUp = vi.fn();
    await act(async () => root.render(<ChatModelControl adapters={[...claudeAdapters, codex]} harness="claude" model="sonnet" onChange={vi.fn()} onSetUp={onSetUp} />));
    await act(async () => trigger().click());
    expect(panel().querySelector('[data-rail="codex"]')).toBeNull();
    expect(panel().querySelector('[data-rail="@setup"]')!.getAttribute("aria-label")).toBe("1 more needs setup");
    await showProvider("@setup");
    expect(reasonLine("codex")?.textContent).toBe(expected);
    expect(reasonLine("claude")).toBeNull();
    await act(async () => panel().querySelector<HTMLButtonElement>('[aria-label="Set up Codex"]')!.click());
    expect(onSetUp).toHaveBeenCalledOnce();
  });

  it("keeps the chat's own provider on the rail, with the reason beside its models", async () => {
    await act(async () => root.render(<ChatModelControl adapters={[...claudeAdapters, { ...adapters[0], available: false, unavailableReason: old }]} harness="codex" model="gpt-balanced" onChange={vi.fn()} />));
    await act(async () => trigger().click());
    expect(panel().querySelector('[data-rail="codex"]')!.getAttribute("aria-current")).toBe("true");
    expect(row("GPT Balanced").disabled).toBe(true);
    expect(reasonLine("codex")?.textContent).toBe(old);
  });
});

describe("ChatModelControl back to default", () => {
  const defaults = { model: { harness: "claude" as const, model: "sonnet" }, effort: "high" };
  const reset = () => panel().querySelector<HTMLButtonElement>('button[aria-label="Back to default"]');
  const props = () => ({ adapters: effortAwareAdapters, harness: "claude" as const, onChange: vi.fn(), onEffortChange: vi.fn(), defaults });

  it("is off on the defaults and absent without any", async () => {
    const own = props();
    await act(async () => root.render(<ChatModelControl {...own} model="sonnet" effort="high" />));
    await act(async () => trigger().click());
    expect(reset()!.disabled).toBe(true);
    await act(async () => root.render(<ChatModelControl {...own} model="sonnet" effort="high" defaults={undefined} />));
    expect(reset()).toBeNull();
  });

  it("puts only the level back on the default model", async () => {
    const own = props();
    await act(async () => root.render(<ChatModelControl {...own} model="sonnet" effort="low" />));
    await act(async () => trigger().click());
    await act(async () => reset()!.click());
    expect(own.onEffortChange).toHaveBeenCalledTimes(1);
    expect(own.onEffortChange).toHaveBeenCalledWith("high");
    expect(own.onChange).not.toHaveBeenCalled();
  });

  it("switches the model back and sends the level once the switch settles", async () => {
    const own = props();
    await act(async () => root.render(<ChatModelControl {...own} model="opus" effort="max" />));
    await act(async () => trigger().click());
    await act(async () => reset()!.click());
    expect(own.onChange).toHaveBeenCalledTimes(1);
    expect(own.onChange).toHaveBeenCalledWith("claude", "sonnet", null);
    expect(own.onEffortChange).not.toHaveBeenCalled();
    expect(level()).toBe("High");
    await act(async () => root.render(<ChatModelControl {...own} model="opus" effort="max" disabled />));
    await act(async () => root.render(<ChatModelControl {...own} model="sonnet" effort={null} />));
    expect(own.onEffortChange).toHaveBeenCalledTimes(1);
    expect(own.onEffortChange).toHaveBeenCalledWith("high");
  });

  it("sends the level once to a host that never goes busy", async () => {
    const own = props();
    await act(async () => root.render(<ChatModelControl {...own} model="opus" effort="max" />));
    await act(async () => trigger().click());
    await act(async () => reset()!.click());
    await act(async () => root.render(<ChatModelControl {...own} model="sonnet" effort={null} />));
    await act(async () => root.render(<ChatModelControl {...own} model="sonnet" effort="high" />));
    expect(own.onEffortChange).toHaveBeenCalledTimes(1);
    expect(own.onEffortChange).toHaveBeenCalledWith("high");
    expect(reset()!.disabled).toBe(true);
  });
});

describe("ChatModelControl benchmark entry", () => {
  const entry = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Benchmark this model");

  it("passes the model on show, the default when none is chosen, and its effort", async () => {
    const onBenchmark = vi.fn();
    await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model={null} effort="high" onEffortChange={vi.fn()} onChange={vi.fn()} onBenchmark={onBenchmark} />));
    expect(entry()).toBeUndefined();
    await act(async () => trigger().click());
    await act(async () => entry()!.click());
    expect(onBenchmark).toHaveBeenCalledWith("claude", "sonnet", "high");
    // It leaves for another screen, so the picker closes behind it.
    expect(panel()).toBeNull();
  });

  it("drops an effort the model does not have", async () => {
    const onBenchmark = vi.fn();
    await act(async () => root.render(<ChatModelControl adapters={effortAwareAdapters} harness="claude" model="haiku" effort="high" onEffortChange={vi.fn()} onChange={vi.fn()} onBenchmark={onBenchmark} />));
    await act(async () => trigger().click());
    await act(async () => entry()!.click());
    expect(onBenchmark).toHaveBeenCalledWith("claude", "haiku", null);
  });

  it("is absent for a harness Bridge cannot isolate, one that is unavailable, and a surface without it", async () => {
    const show = async (props: Partial<Parameters<typeof ChatModelControl>[0]>) => {
      await act(async () => root.render(<ChatModelControl key={JSON.stringify(props)} adapters={adapters} harness="codex" model="gpt-balanced" onChange={vi.fn()} {...props} />));
      await act(async () => trigger().click());
      expect(panel()).not.toBeNull();
      return entry();
    };
    expect(await show({ onBenchmark: vi.fn() })).toBeTruthy();
    expect(await show({ harness: "cursor", model: "cursor/default", onBenchmark: vi.fn() })).toBeUndefined();
    expect(await show({ adapters: [{ ...adapters[0], available: false, unavailableReason: "Signed out" }], onBenchmark: vi.fn() })).toBeUndefined();
    expect(await show({})).toBeUndefined();
  });
});
