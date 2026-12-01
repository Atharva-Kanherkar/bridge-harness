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

  it("offers an update and the agent's own sign-in for an installed agent", async () => {
    const authenticate = vi.spyOn(bridgeApi, "authenticateAcpAgent");
    const view = await mount();
    const gemini = view.row("gemini");
    expect(gemini?.getAttribute("data-state")).toBe("update");
    expect(view.button("Update Gemini CLI to 0.71.1", gemini)).not.toBeNull();
    await view.click(view.button("Log in with Google", gemini));
    expect(authenticate).toHaveBeenCalledWith("gemini", "oauth-personal");
    await view.unmount();
  });

  it("shows a running install and a failed one", async () => {
    vi.spyOn(bridgeApi, "acpRegistry").mockResolvedValue({
      stale: false,
      fetchedAt: new Date().toISOString(),
      agents: [
        { id: "goose", name: "goose", version: "1", description: "", authors: [], license: "MIT", distributions: ["binary"], installMethod: "binary", operation: { kind: "install", running: true } },
        { id: "amp-acp", name: "Amp", version: "1", description: "", authors: [], license: "MIT", distributions: ["binary"], installMethod: "binary", operation: { kind: "install", running: false, error: "Amp failed its integrity check" } },
      ],
    });
    const view = await mount();
    expect(view.host.querySelector('[data-testid="acp-working-goose"]')?.textContent).toContain("Installing");
    expect(view.host.querySelector('[data-testid="acp-failure-amp-acp"]')?.textContent).toContain("integrity check");
    await view.unmount();
  });
});
