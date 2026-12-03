// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import type { SharedCapabilities } from "../../protocol/generated/protocol";
import { SharedCapabilitiesSettings, sharedSummary } from "./SharedCapabilitiesSettings";

function view(overrides: Partial<SharedCapabilities> = {}): SharedCapabilities {
  return {
    harness: "claude",
    sharedHome: "/Users/ada/.claude",
    shared: [
      { kind: "skill", name: "adhd" },
      { kind: "skill", name: "checkdevelop" },
      { kind: "instructions", name: "CLAUDE.md" },
      { kind: "mcpServer", name: "railway" },
      { kind: "plugin", name: "vercel@claude-plugins-official" },
    ],
    accounts: [{
      id: "personal",
      label: "Personal",
      home: "/Users/ada/.claude_personal",
      layout: "linked",
      onlyHere: [
        { kind: "skill", name: "notes", status: "adoptable" },
        { kind: "mcpServer", name: "railway", status: "conflict" },
      ],
      kept: ["Sign-in", "Chats and history", "claude.ai synced skills"],
    }],
    ...overrides,
  };
}

async function mount(api: Parameters<typeof SharedCapabilitiesSettings>[0]["api"]) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  await act(async () => root.render(<SharedCapabilitiesSettings harness="claude" label="Claude Code" accountKey="personal" api={api} />));
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  return { container, button, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

afterEach(() => vi.restoreAllMocks());

describe("SharedCapabilitiesSettings", () => {
  it("summarizes the shared set and the folder it comes from", async () => {
    const api = { getSharedCapabilities: vi.fn().mockResolvedValue(view()), adoptSharedCapability: vi.fn() };
    const mounted = await mount(api);
    expect(api.getSharedCapabilities).toHaveBeenCalledWith("claude");
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("Shared with all accounts");
    expect(text).toContain("2 skills · 1 plugin · 1 MCP server · CLAUDE.md");
    expect(mounted.container.querySelector(`[data-tip="/Users/ada/.claude"]`)?.textContent).toBe("from /Users/ada/.claude");
    expect(text).toContain("Sees everything above. Keeps its own sign-in, chats and history, claude.ai synced skills.");
    await mounted.unmount();
  });

  it("shares an item only one account has and shows the fresh view", async () => {
    const after = view({
      shared: [...view().shared, { kind: "skill", name: "notes" }],
      accounts: [{ ...view().accounts[0], onlyHere: [] }],
    });
    const api = { getSharedCapabilities: vi.fn().mockResolvedValue(view()), adoptSharedCapability: vi.fn().mockResolvedValue(after) };
    const mounted = await mount(api);
    expect(mounted.container.textContent).toContain("Only on Personal");
    await act(async () => mounted.button("Share notes with every account")!.click());
    expect(api.adoptSharedCapability).toHaveBeenCalledWith("claude", "personal", "skill", "notes");
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toBe("notes is shared with every Claude Code account now.");
    expect(mounted.container.textContent).not.toContain("Only on Personal");
    expect(mounted.container.textContent).toContain("3 skills");
    await mounted.unmount();
  });

  it("shows a conflict without a Share button", async () => {
    const api = { getSharedCapabilities: vi.fn().mockResolvedValue(view()), adoptSharedCapability: vi.fn() };
    const mounted = await mount(api);
    expect(mounted.container.textContent).toContain("Differs from the shared copy");
    expect(mounted.button("Share railway with every account")).toBeNull();
    await mounted.unmount();
  });

  it("says why when the view cannot be read or an item cannot be shared", async () => {
    const failing = { getSharedCapabilities: vi.fn().mockRejectedValue(new Error("disk on fire")), adoptSharedCapability: vi.fn() };
    const mounted = await mount(failing);
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toBe("Disk on fire.");
    await mounted.unmount();

    const refusing = {
      getSharedCapabilities: vi.fn().mockResolvedValue(view()),
      adoptSharedCapability: vi.fn().mockRejectedValue(new Error("This account's skill notes differs from the shared one.")),
    };
    const second = await mount(refusing);
    await act(async () => second.button("Share notes with every account")!.click());
    expect(second.container.querySelector('[role="alert"]')?.textContent).toContain("differs from the shared one");
    expect(second.container.textContent).toContain("Only on Personal");
    await second.unmount();
  });

  it("names a shadow account as using the own home, and an empty set plainly", async () => {
    const shadow = view({ shared: [], accounts: [{ ...view().accounts[0], layout: "shadowHome", onlyHere: [], kept: ["Sign-in"] }] });
    const api = { getSharedCapabilities: vi.fn().mockResolvedValue(shadow), adoptSharedCapability: vi.fn() };
    const mounted = await mount(api);
    expect(mounted.container.textContent).toContain("Uses your own Claude Code home directly. Keeps its own sign-in.");
    expect(sharedSummary(shadow)).toBe("Nothing installed yet");
    await mounted.unmount();
  });

  it("uses the mock backend outside the app", async () => {
    const mounted = await mount(undefined);
    expect(mounted.container.textContent).toContain("Shared with all accounts");
    await mounted.unmount();
    expect(bridgeApi.getSharedCapabilities).toBeTypeOf("function");
  });
});
