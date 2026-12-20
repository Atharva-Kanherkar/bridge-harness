// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi, resetMockAcpRegistry } from "../../api";
import { resetRegistryAgents } from "../../acpRegistry";
import { AcpRegistryPanel } from "./AcpRegistryPanel";

async function mount(onAgentsChanged?: () => void) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(<AcpRegistryPanel onAgentsChanged={onAgentsChanged} />); });
  await act(async () => { await Promise.resolve(); });
  return {
    host,
    row: (id: string) => host.querySelector(`[data-testid="acp-entry-${id}"]`),
    button: (label: string, within?: Element | null) =>
      [...(within ?? host).querySelectorAll("button")].find(node => node.getAttribute("aria-label") === label || (!node.hasAttribute("aria-label") && node.textContent?.trim() === label)) ?? null,
    type: async (value: string) => {
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Search agents"]');
      expect(input).not.toBeNull();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, value);
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    click: async (node: Element | null) => {
      expect(node, "control must exist").not.toBeNull();
      await act(async () => { (node as HTMLButtonElement).click(); });
      await act(async () => { await Promise.resolve(); });
    },
    unmount: () => act(async () => { root.unmount(); host.remove(); }),
  };
}

afterEach(() => {
  resetMockAcpRegistry();
  resetRegistryAgents();
  vi.restoreAllMocks();
});

describe("AcpRegistryPanel", () => {
  it("lists every registry agent with its logo, license and source", async () => {
    const view = await mount();
    for (const id of ["amp-acp", "antigravity-acp", "claude-acp", "gemini", "goose", "minion-code"]) {
      expect(view.row(id), id).not.toBeNull();
    }
    expect(view.row("goose")?.querySelector('[data-registry-icon="true"] image')).not.toBeNull();
    // An agent without a logo still gets a mark.
    expect(view.row("minion-code")?.querySelector("svg")).not.toBeNull();
    expect(view.row("goose")?.textContent).toContain("Apache-2.0");
    expect(view.row("goose")?.querySelector('a[href="https://github.com/block/goose"]')).not.toBeNull();
    expect(view.host.textContent).toContain("third-party programs");
    await view.unmount();
  });

  it("is titled More agents and never names the registry or the protocol", async () => {
    const view = await mount();
    expect(view.host.textContent).toContain("More agents");
    expect(view.host.textContent).toContain("keeps them up to date");
    // Bridge's own words only: an agent's description is its maker's text.
    const chrome = view.host.cloneNode(true) as HTMLElement;
    chrome.querySelectorAll('[data-testid^="acp-entry-"]').forEach(row => row.remove());
    expect(chrome.textContent).not.toMatch(/registry|agent client protocol|\bACP\b/i);
    await view.unmount();
  });

  it("shows a registry agent Bridge already runs as built in, with no Add", async () => {
    const view = await mount();
    const claude = view.row("claude-acp");
    expect(claude?.getAttribute("data-state")).toBe("built_in");
    expect(claude?.textContent).toContain("Built in as Claude");
    expect(view.button("Add Claude Agent", claude)).toBeNull();
    await view.unmount();
  });

  it("filters by search", async () => {
    const view = await mount();
    await view.type("block");
    expect(view.row("goose")).not.toBeNull();
    expect(view.row("amp-acp")).toBeNull();
    await view.type("nothing like this");
    expect(view.host.textContent).toContain('No agent matches "nothing like this"');
    await view.unmount();
  });

  it("adds an agent and then offers to remove it", async () => {
    const changed = vi.fn();
    const install = vi.spyOn(bridgeApi, "installAcpAgent");
    const view = await mount(changed);
    await view.click(view.button("Add goose", view.row("goose")));
    expect(install).toHaveBeenCalledWith("goose");
    expect(changed).toHaveBeenCalled();
    expect(view.row("goose")?.getAttribute("data-state")).toBe("installed");
    await view.click(view.button("Remove goose", view.row("goose")));
    expect(view.row("goose")?.textContent).toContain("Remove goose?");
    await view.click(view.button("Remove", view.row("goose")));
    expect(view.row("goose")?.getAttribute("data-state")).toBe("available");
    await view.unmount();
  });

  it("never asks the person to update an added agent, and offers its own sign-in", async () => {
    const authenticate = vi.spyOn(bridgeApi, "authenticateAcpAgent");
    const view = await mount();
    const gemini = view.row("gemini");
    // A newer listed version is Bridge's to apply in the background.
    expect(gemini?.getAttribute("data-state")).toBe("installed");
    expect([...(gemini?.querySelectorAll("button") ?? [])].some(button => /update/i.test(button.textContent ?? "") || /update/i.test(button.getAttribute("aria-label") ?? ""))).toBe(false);
    await view.click(view.button("Log in with Google", gemini));
    expect(authenticate).toHaveBeenCalledWith("gemini", "oauth-personal");
    await view.unmount();
  });

  it("shows a running install on its own busy control, and a failed one", async () => {
    vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue({
      stale: false,
      fetchedAt: new Date().toISOString(),
      agents: [
        { id: "goose", name: "goose", version: "1", description: "", authors: [], license: "MIT", distributions: ["binary"], installMethod: "binary", operation: { kind: "install", running: true } },
        { id: "amp-acp", name: "Amp", version: "1", description: "", authors: [], license: "MIT", distributions: ["binary"], installMethod: "binary", operation: { kind: "install", running: false, error: "Amp failed its integrity check" } },
      ],
    });
    const view = await mount();
    const busy = view.button("Add goose", view.row("goose"));
    expect(busy?.hasAttribute("disabled")).toBe(true);
    expect(view.row("goose")?.querySelector('[role="status"]')?.textContent).toBe("Installing goose");
    expect(view.row("goose")?.textContent).not.toContain("…");
    expect(view.host.querySelector('[data-testid="acp-failure-amp-acp"]')?.textContent).toContain("integrity check");
    await view.unmount();
  });

  it("never links a source that is not plain HTTP(S)", async () => {
    vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue({
      stale: false,
      fetchedAt: new Date().toISOString(),
      agents: [{ id: "evil", name: "Evil", version: "1", description: "", authors: [], license: "MIT", distributions: ["binary"], installMethod: "binary", repository: "javascript:alert(1)" }],
    });
    const view = await mount();
    expect(view.row("evil")?.querySelector("a")).toBeNull();
    await view.unmount();
  });

  it("keeps the newest answer when an older request finishes last", async () => {
    const old = { stale: false, fetchedAt: new Date().toISOString(), agents: [{ id: "goose", name: "goose", version: "1", description: "", authors: [], license: "MIT", distributions: ["binary"], installMethod: "binary" }] };
    const fresh = { ...old, agents: [{ ...old.agents[0], installed: { version: "1", distribution: "binary", installedAt: "", updateAvailable: false, signInMethods: [] } }] };
    vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue(old);
    let finishRefresh: (value: typeof old) => void = () => undefined;
    vi.spyOn(bridgeApi, "refreshAcpRegistry").mockImplementation(() => new Promise(resolve => { finishRefresh = resolve; }));
    vi.spyOn(bridgeApi, "installAcpAgent").mockResolvedValue(fresh);
    const view = await mount();
    // A slow refresh starts, then a faster install answers first.
    await view.click(view.button("Refresh the agent catalog"));
    await view.click(view.button("Add goose", view.row("goose")));
    expect(view.row("goose")?.getAttribute("data-state")).toBe("installed");
    await act(async () => { finishRefresh(old); await Promise.resolve(); });
    expect(view.row("goose")?.getAttribute("data-state")).toBe("installed");
    await view.unmount();
  });

  it("explains an agent that only reads a key from the environment", async () => {
    vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue({
      stale: false,
      fetchedAt: new Date().toISOString(),
      agents: [{
        id: "qwen-code", name: "Qwen Code", version: "1", description: "", authors: [], license: "MIT", distributions: ["npx"], installMethod: "npx",
        installed: { version: "1", distribution: "npx", installedAt: "", updateAvailable: false, signInMethods: [{ id: "key", name: "API key", kind: "env_var", terminal: false, variables: ["OPENAI_API_KEY"] }] },
      }],
    });
    const view = await mount();
    const text = view.row("qwen-code")?.textContent ?? "";
    expect(text).toContain("Qwen Code reads its key from OPENAI_API_KEY. Set it in your environment and restart Bridge.");
    expect(text).not.toContain("Or set");
    await view.unmount();
  });

  it("shows a broken install with Reinstall, and closes an open terminal sign-in on Remove", async () => {
    const cancel = vi.spyOn(bridgeApi, "cancelProviderLogin").mockResolvedValue(undefined);
    vi.spyOn(bridgeApi, "startProviderLogin").mockResolvedValue({ workspaceId: "provider-login", terminalId: "goose" });
    vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue({
      stale: false,
      fetchedAt: new Date().toISOString(),
      agents: [{
        id: "goose", name: "goose", version: "1", description: "", authors: [], license: "MIT", distributions: ["binary"], installMethod: "binary",
        installed: {
          version: "1", distribution: "binary", installedAt: "", updateAvailable: false, problem: "goose could not start: Internal error",
          signInMethods: [{ id: "configure", name: "Configure Provider", kind: "terminal", terminal: true }],
        },
      }],
    });
    vi.spyOn(bridgeApi, "uninstallAcpAgent").mockResolvedValue({ stale: false, agents: [] });
    const view = await mount();
    const row = view.row("goose");
    expect(row?.getAttribute("data-state")).toBe("broken");
    expect(view.host.querySelector('[data-testid="acp-problem-goose"]')?.textContent).toContain("Internal error");
    expect(view.button("Reinstall goose", row)).not.toBeNull();
    await view.click(view.button("Configure Provider in a terminal", row));
    expect(bridgeApi.startProviderLogin).toHaveBeenCalledWith("goose", undefined, "configure");
    await view.click(view.button("Remove goose", row));
    await view.click([...(row?.querySelectorAll("button") ?? [])].reverse().find(node => node.textContent?.trim() === "Remove") ?? null);
    expect(cancel).toHaveBeenCalledWith("goose");
    await view.unmount();
  });

  const antigravity = (installed: Record<string, unknown>, operation?: { kind: string; running: boolean }) => ({
    stale: false,
    fetchedAt: new Date().toISOString(),
    agents: [{
      id: "antigravity-acp", name: "Google Antigravity", version: "1.5.2", description: "", authors: [], license: "proprietary",
      distributions: ["binary"], installMethod: "binary", operation,
      installed: {
        version: "1.5.2", distribution: "binary", installedAt: "2026-12-01T00:00:00Z", updateAvailable: false,
        signInMethods: [
          { id: "oauth-personal", name: "Log in with Google", kind: "agent", terminal: false, variables: [] },
          { id: "gemini-api-key", name: "Gemini API key", kind: "agent", terminal: false, variables: [] },
        ],
        signedIn: false, checking: false, ...installed,
      },
    }],
  });

  // testing/perf-acp-opt-in-prewarm.md E8.
  it("gives an added agent a Start while you type switch that saves the same choice as the dialog", async () => {
    vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue(antigravity({ signedIn: true }) as never);
    let warmStart: Record<string, boolean> = {};
    vi.spyOn(bridgeApi, "getAppPreferences").mockImplementation(async () => ({ revision: 0, values: { warmStart: { ...warmStart } } }));
    const save = vi.spyOn(bridgeApi, "saveAppPreferences").mockImplementation(async values => {
      warmStart = { ...warmStart, ...values.warmStart };
      return { revision: 1, values: { warmStart: { ...warmStart } } };
    });
    const view = await mount();
    await act(async () => { await Promise.resolve(); });
    const row = view.row("antigravity-acp");
    expect(row?.textContent).toContain("Start while you type");
    expect(row?.textContent).toContain("leaves an empty conversation");
    const toggle = () => row?.querySelector<HTMLElement>('[aria-label="Start Google Antigravity while you type"]') ?? null;
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    await view.click(toggle());
    expect(save).toHaveBeenCalledWith({ warmStart: { "antigravity-acp": true } });
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    await view.click(toggle());
    expect(save).toHaveBeenLastCalledWith({ warmStart: { "antigravity-acp": false } });
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    await view.unmount();
  });

  it("offers no warm start for an agent that is not added", async () => {
    const view = await mount();
    expect(view.row("goose")?.textContent).not.toContain("Start while you type");
    await view.unmount();
  });

  it("tucks the sign-in methods away once signed in, behind Change sign-in", async () => {
    vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue(antigravity({ signedIn: true }) as never);
    const view = await mount();
    const row = view.row("antigravity-acp");
    expect(row?.textContent).toContain("Signed in");
    expect(view.button("Log in with Google", row)).toBeNull();
    await view.click(view.button("Change how Google Antigravity signs in", row));
    expect(view.button("Log in with Google", row)).not.toBeNull();
    expect(row?.textContent).toContain("Change sign-in");
    await view.click(view.button("Cancel", row));
    expect(view.button("Log in with Google", row)).toBeNull();
    await view.unmount();
  });

  it("says what a running sign-in waits on, then that models are loading", async () => {
    const registry = vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue(antigravity({}, { kind: "sign_in", running: true }) as never);
    const view = await mount();
    const wait = () => view.host.querySelector('[data-testid="acp-wait-antigravity-acp"]');
    expect(wait()?.querySelector('[role="status"]')?.textContent).toBe("Waiting for you to finish signing in");
    expect(view.button("Log in with Google", view.row("antigravity-acp"))).toBeNull();
    expect(view.row("antigravity-acp")?.querySelectorAll('[role="status"]').length).toBe(1);

    registry.mockResolvedValue(antigravity({ checking: true }, { kind: "sign_in", running: true }) as never);
    await view.unmount();
    const next = await mount();
    expect(next.host.querySelector('[data-testid="acp-wait-antigravity-acp"] [role="status"]')?.textContent).toBe("Loading Google Antigravity's models");

    registry.mockResolvedValue(antigravity({ signedIn: true }) as never);
    await next.unmount();
    const done = await mount();
    expect(done.host.querySelector('[data-testid="acp-wait-antigravity-acp"]')).toBeNull();
    expect(done.row("antigravity-acp")?.textContent).toContain("Signed in");
    await done.unmount();
  });
});
