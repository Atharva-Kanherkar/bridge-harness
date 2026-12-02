// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { AdapterDescriptor, UnavailableKind } from "../types";
import type { ManagedAgentStatus } from "../protocol/generated/protocol";
import { ModelSetupWizard } from "./ModelSetupWizard";

const codex: AdapterDescriptor = {
  id: "codex", label: "Codex", available: true, authState: "signed_in", capabilities: [],
  models: (["fast", "standard", "strong"] as const).map(tier => ({ id: tier, label: tier, tier, defaultForTier: true })),
};
const installed: ManagedAgentStatus = { agentId: "codex", label: "Codex", backing: "external", state: "external", pinnedVersion: "1", removable: false, consecutiveFailures: 0, updateAvailable: false };
const missing: ManagedAgentStatus = { ...installed, agentId: "opencode", label: "OpenCode", backing: "none", state: "not_installed" };
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("first-run choose and connect", () => {
  let host: HTMLDivElement;
  let root: Root;
  let agents: ManagedAgentStatus[];
  let adapters: AdapterDescriptor[];
  const complete = vi.fn();
  const errors = vi.fn();
  const button = (label: string) => [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
  const click = async (label: string) => { await act(async () => { button(label).click(); await flush(); }); };
  const select = async (label: string) => { await act(async () => { [...host.querySelectorAll("label")].find(item => item.textContent?.includes(label))!.querySelector<HTMLInputElement>("input")!.click(); await flush(); }); };
  const render = async ({ notice, onUpdateCodex }: { notice?: ReactNode; onUpdateCodex?: () => void } = {}) => { await act(async () => { root.render(<ModelSetupWizard adapters={adapters} onComplete={complete} onError={errors} notice={notice} onUpdateCodex={onUpdateCodex} />); await flush(); }); };

  beforeEach(async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    agents = [installed, missing]; adapters = [codex]; complete.mockReset(); errors.mockReset();
    const health = await bridgeApi.health();
    vi.spyOn(bridgeApi, "listManagedAgents").mockImplementation(async () => ({ agents }));
    vi.spyOn(bridgeApi, "refreshModelCatalogs").mockImplementation(async () => ({ ...health, adapters }));
    vi.spyOn(bridgeApi, "health").mockImplementation(async () => ({ ...health, adapters }));
    vi.spyOn(bridgeApi, "saveModelProfiles").mockImplementation(async profiles => ({ complete: true, activeVersion: 1, profiles: profiles.map(profile => ({ ...profile, version: 1, schemaVersion: 1, profileId: profile.purpose, canonicalRole: "implementation" as const, createdAt: "now" })) }));
    vi.spyOn(bridgeApi, "saveHarnessConfig");
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });

  it("renders a notice above the header, and starts the column with the header without one", async () => {
    await render();
    const column = host.querySelector("main > div")!;
    expect(column.firstElementChild?.tagName).toBe("HEADER");
    await render({ notice: <p data-testid="notice">Heads up</p> });
    expect(column.firstElementChild?.getAttribute("data-testid")).toBe("notice");
    expect(column.firstElementChild?.nextElementSibling?.tagName).toBe("HEADER");
  });

  it("explains ownership and requires a choice with no skip path", async () => {
    await render();
    expect(host.textContent).toContain("Bridge uses your copy while it is current");
    expect(host.textContent).toContain("Bridge installs it and keeps it up to date");
    expect(host.textContent).not.toMatch(/managed|registry/i);
    expect(host.textContent).toContain("Your own copy");
    expect(host.textContent).toContain("Not installed");
    expect(button("Continue").disabled).toBe(true);
    expect(host.textContent).not.toContain("Skip");
    await select("Codex"); await click("Continue");
    expect(button("Start using Bridge").disabled).toBe(false);
    expect(host.textContent).not.toContain("OpenCode");
  });
  it("creates recommended profiles only for the selected agent and persists enabled choices", async () => {
    adapters = [codex, { ...codex, id: "claude", label: "Claude Code" }];
    await render(); await select("Codex"); await click("Continue"); await click("Start using Bridge");
    expect(complete).toHaveBeenCalledOnce();
    const profiles = vi.mocked(bridgeApi.saveModelProfiles).mock.calls[0][0];
    expect(profiles).toHaveLength(9);
    expect(profiles.every(profile => profile.provider === "codex")).toBe(true);
    expect(vi.mocked(bridgeApi.saveHarnessConfig).mock.calls.some(([config]) => config.id === "claude" && !config.enabled)).toBe(true);
  });
  it("can finish with one real model without inventing missing model tiers", async () => {
    adapters = [{ ...codex, models: [{ id: "only", label: "Only model", tier: "standard", defaultForTier: true, supportedEffortLevels: ["low"] }] }];
    await render(); await select("Codex"); await click("Continue"); await click("Start using Bridge");
    expect(complete).toHaveBeenCalledOnce();
    const profiles = vi.mocked(bridgeApi.saveModelProfiles).mock.calls[0][0];
    expect(profiles.every(profile => profile.model === "only" && profile.effort === "low")).toBe(true);
    expect(profiles.find(profile => profile.purpose === "planner")?.selectionMode).toBe("pinned");
  });
  it("does not mark setup complete when no usable model is reported", async () => {
    adapters = [{ ...codex, models: [] }];
    await render(); await select("Codex"); await click("Continue"); await click("Start using Bridge");
    expect(complete).not.toHaveBeenCalled();
    expect(bridgeApi.saveModelProfiles).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
  });
  it("offers Pi, a runtime-catalog agent Bridge does not manage, and finishes once Pi reports a usable model", async () => {
    const pi: AdapterDescriptor = { id: "pi", label: "Pi", available: true, authState: "signed_in", version: "1.1.0", capabilities: [], defaultModel: "openrouter/vendor/model",
      models: [{ id: "openrouter/vendor/model", label: "Model · openrouter", tier: "standard", defaultForTier: true, supportedEffortLevels: ["off", "low", "high"] }] };
    agents = [installed]; adapters = [codex, pi];
    await render(); await select("Pi"); await click("Continue"); await click("Start using Bridge");
    expect(complete).toHaveBeenCalledOnce();
    const profiles = vi.mocked(bridgeApi.saveModelProfiles).mock.calls[0][0];
    expect(profiles.every(profile => profile.provider === "pi" && profile.model === "openrouter/vendor/model")).toBe(true);
  });
  it("shows Pi's own install guidance when Bridge cannot install it", async () => {
    agents = [installed];
    adapters = [codex, { id: "pi", label: "Pi", available: false, authState: "unknown", capabilities: [], models: [],
      unavailableReason: "Pi is not installed. Install @earendil-works/pi-coding-agent and configure providers with pi, then refresh Coding agents." }];
    await render(); await select("Pi"); await click("Continue");
    expect(host.textContent).toContain("Install @earendil-works/pi-coding-agent");
    expect(button("Start using Bridge").disabled).toBe(true);
  });
  it.each(["signed_out", "unknown"] as const)("blocks %s sign-in instead of calling it ready", async authState => {
    adapters = [{ ...codex, authState }];
    await render(); await select("Codex"); await click("Continue");
    expect(button("Start using Bridge").disabled).toBe(true);
    expect(button("Sign in to Codex")).toBeTruthy();
    expect(host.textContent).not.toContain("Sign-in found");
  });
  it("cancelling sign-in rechecks state and does not complete setup", async () => {
    adapters = [{ ...codex, authState: "signed_out" }];
    await render(); await select("Codex"); await click("Continue"); await click("Sign in to Codex");
    await click("Cancel");
    expect(bridgeApi.refreshModelCatalogs).toHaveBeenCalled();
    expect(button("Start using Bridge").disabled).toBe(true);
    expect(complete).not.toHaveBeenCalled();
  });
  it("installing a selected missing agent still requires its sign-in", async () => {
    vi.spyOn(bridgeApi, "installManagedAgent").mockImplementation(async agentId => {
      const status: ManagedAgentStatus = { ...missing, backing: "managed", state: "ready", removable: true };
      agents = [installed, status]; adapters = [codex, { ...codex, id: "opencode", label: "OpenCode", authState: "signed_out" }];
      return { agentId, kind: "install", outcome: "installed", status };
    });
    await render(); await select("OpenCode"); await click("Continue");
    expect(button("Start using Bridge").disabled).toBe(true);
    await click("Install with Bridge");
    expect(bridgeApi.installManagedAgent).toHaveBeenCalledWith("opencode");
    expect(host.textContent).toContain("Kept up to date by Bridge");
    expect(button("Start using Bridge").disabled).toBe(true);
    adapters = [codex, { ...codex, id: "opencode", label: "OpenCode" }];
    await click("Check again"); await click("Start using Bridge");
    expect(complete).toHaveBeenCalledOnce();
  });
  it("keeps installation failures actionable and lets the user deselect an unfinished agent", async () => {
    vi.spyOn(bridgeApi, "installManagedAgent").mockRejectedValue(new Error("Download failed"));
    await render(); await select("Codex"); await select("OpenCode"); await click("Continue"); await click("Install with Bridge");
    expect(host.textContent).toContain("Download failed");
    expect(button("Start using Bridge").disabled).toBe(true);
    await click("Change agents"); await select("OpenCode"); await click("Continue");
    expect(button("Start using Bridge").disabled).toBe(false);
  });
  it("does not offer installation without a native package recipe", async () => {
    agents = [{ ...missing, pinnedVersion: null }]; adapters = [];
    await render(); await select("OpenCode"); await click("Continue");
    expect(button("Install with Bridge")).toBeUndefined();
    expect(host.textContent).toContain("Bridge cannot install this agent");
    expect(button("Start using Bridge").disabled).toBe(true);
  });
  it("rechecks readiness immediately before completion", async () => {
    await render(); await select("Codex"); await click("Continue");
    adapters = [{ ...codex, authState: "unknown" }];
    await click("Start using Bridge");
    expect(complete).not.toHaveBeenCalled();
    expect(bridgeApi.saveModelProfiles).not.toHaveBeenCalled();
    expect(host.textContent).toContain("One of your selected agents is not ready");
  });
  it("shows save errors and retries instead of entering the interface", async () => {
    vi.mocked(bridgeApi.saveModelProfiles).mockRejectedValueOnce(new Error("Save failed"));
    await render(); await select("Codex"); await click("Continue"); await click("Start using Bridge");
    expect(host.textContent).toContain("Save failed"); expect(complete).not.toHaveBeenCalled();
    await click("Start using Bridge"); expect(complete).toHaveBeenCalledOnce();
  });
  it("offers a retry when discovery fails", async () => {
    vi.mocked(bridgeApi.listManagedAgents).mockRejectedValueOnce(new Error("Detection failed"));
    await render(); expect(host.textContent).toContain("Detection failed"); expect(button("Continue").disabled).toBe(true);
    await click("Check again"); await select("Codex"); expect(button("Continue").disabled).toBe(false);
  });
  it.each(["cursor", "grok"])("completes %s-only setup from unknown auth and an empty discovery catalog", async id => {
    const label = id === "cursor" ? "Cursor" : "Grok";
    adapters = [{ ...codex, id, label, authState: "unknown", models: [] }];
    agents = [{ ...installed, agentId: id, label }];
    const prepare = vi.spyOn(bridgeApi, "prepareAgentSetup").mockImplementation(async () => {
      adapters = [{ ...codex, id, label, models: [{ id: "real-model", label: "Real model", tier: "standard", defaultForTier: true }] }];
      return adapters[0];
    });
    await render(); await select(label); await click("Continue");
    expect(prepare).toHaveBeenCalledWith(id);
    expect(button("Start using Bridge").disabled).toBe(false);
    await click("Start using Bridge");
    expect(prepare).toHaveBeenCalledTimes(2); // Final completion must recheck.
    expect(complete).toHaveBeenCalledOnce();
    expect(vi.mocked(bridgeApi.saveModelProfiles).mock.calls[0][0].every(profile => profile.provider === id && profile.model === "real-model")).toBe(true);
  });
  it("keeps a failed Cursor setup check unresolved and offers sign-in", async () => {
    agents = [{ ...installed, agentId: "cursor", label: "Cursor" }];
    adapters = [{ ...codex, id: "cursor", label: "Cursor", authState: "unknown", models: [] }];
    vi.spyOn(bridgeApi, "prepareAgentSetup").mockImplementation(async () => {
      adapters = [{ ...adapters[0], available: false, authState: "signed_out" }];
      throw new Error("Cursor needs sign-in");
    });
    await render(); await select("Cursor"); await click("Continue");
    expect(button("Start using Bridge").disabled).toBe(true);
    expect(button("Sign in to Cursor")).toBeTruthy();
    expect(host.textContent).toContain("Cursor needs sign-in");
    expect(complete).not.toHaveBeenCalled();
    expect(bridgeApi.saveModelProfiles).not.toHaveBeenCalled();
  });
  it("rechecks Cursor sign-in at final submission and clears stale readiness", async () => {
    agents = [{ ...installed, agentId: "cursor", label: "Cursor" }];
    adapters = [{ ...codex, id: "cursor", label: "Cursor", authState: "unknown", models: [] }];
    vi.spyOn(bridgeApi, "prepareAgentSetup")
      .mockImplementationOnce(async () => {
        adapters = [{ ...codex, id: "cursor", label: "Cursor" }];
        return adapters[0];
      })
      .mockImplementationOnce(async () => {
        adapters = [{ ...adapters[0], available: false, authState: "signed_out", models: [] }];
        throw new Error("Cursor needs sign-in");
      });
    await render(); await select("Cursor"); await click("Continue");
    expect(button("Start using Bridge").disabled).toBe(false);
    await click("Start using Bridge");
    expect(button("Start using Bridge").disabled).toBe(true);
    expect(button("Sign in to Cursor")).toBeTruthy();
    expect(host.textContent).toContain("Cursor needs sign-in");
    expect(complete).not.toHaveBeenCalled();
    expect(bridgeApi.saveModelProfiles).not.toHaveBeenCalled();
  });
  it("can use health-verified agents when installation detection keeps failing", async () => {
    vi.mocked(bridgeApi.listManagedAgents).mockRejectedValue(new Error("Detection failed"));
    await render(); await select("Codex");
    expect(button("Continue").disabled).toBe(true);
    await click("Use detected agents"); await click("Continue");
    expect(host.textContent).toContain("Installation found; source could not be checked");
    expect(button("Install with Bridge")).toBeUndefined();
    await click("Start using Bridge");
    expect(complete).toHaveBeenCalledOnce();
  });
  it("health fallback cannot bypass unknown sign-in", async () => {
    vi.mocked(bridgeApi.listManagedAgents).mockRejectedValue(new Error("Detection failed"));
    adapters = [{ ...codex, authState: "unknown" }];
    await render(); await select("Codex"); await click("Use detected agents"); await click("Continue");
    expect(button("Start using Bridge").disabled).toBe(true);
    expect(complete).not.toHaveBeenCalled();
  });

  // An agent that is installed and signed in but cannot start: the card says
  // why, in the adapter's words, and never offers a sign-in that cannot help.
  // Each sentence arrives with the kind the backend sends it with.
  const fixture = JSON.parse(readFileSync("testing/fixtures/agent-availability/reasons.json", "utf8")) as { reasons: Record<string, { agent: string; kind: UnavailableKind; text: string; example: { path?: string; version?: string } }> };
  const blockers = Object.entries(fixture.reasons)
    .filter(([, reason]) => reason.agent === "codex" || reason.agent === "claude")
    .map(([key, reason]) => ({ key, agent: reason.agent, kind: reason.kind, text: reason.text.replace("{path}", reason.example.path ?? "").replace("{version}", reason.example.version ?? "") }));
  const claudeAgent: ManagedAgentStatus = { ...installed, agentId: "claude", label: "Claude Code", backing: "managed", state: "ready", removable: true };
  it.each(blockers.flatMap(row => (["signed_in", "signed_out"] as const).map(authState => ({ ...row, authState }))))("shows $key whole, $authState, with no sign-in, and keeps Check again", async ({ agent, kind, text, authState }) => {
    const label = agent === "codex" ? "Codex" : "Claude Code";
    agents = [installed, claudeAgent];
    adapters = [{ ...codex, id: agent, label, available: false, authState, version: "0.3.209", unavailableReason: text, unavailableKind: kind }];
    const update = vi.fn();
    const install = vi.spyOn(bridgeApi, "installManagedAgent").mockImplementation(async agentId => ({ agentId, kind: "install", outcome: "installed", status: agents.find(item => item.agentId === agentId)! }));
    await render({ onUpdateCodex: update }); await select(label); await click("Continue");
    const card = host.querySelector(`[data-testid="onboarding-agent-${agent}"]`)!;
    expect(card.querySelector('[data-testid="onboarding-agent-reason"]')?.textContent).toBe(text);
    expect(card.textContent).toContain("cannot start");
    expect(card.textContent).not.toContain("Sign-in found");
    expect([...card.querySelectorAll("button")].some(item => item.textContent?.startsWith("Sign in"))).toBe(false);
    expect([...card.querySelectorAll("button")].some(item => item.textContent === "Check again")).toBe(true);
    expect(button("Start using Bridge").disabled).toBe(true);
    const offersUpdate = [...card.querySelectorAll("button")].find(item => item.textContent === "Update Codex");
    expect(Boolean(offersUpdate)).toBe(text.includes("is incompatible with Bridge"));
    // Bridge installs its own current Codex rather than sending the person to
    // update theirs.
    if (offersUpdate) { await act(async () => { offersUpdate.click(); await flush(); }); expect(install).toHaveBeenCalledWith("codex"); expect(update).not.toHaveBeenCalled(); }
  });
  // OpenCode reports "no models" and "not finished starting" while signed out
  // too, so those leave the sign-in in place; a runtime it cannot start does not.
  const openCodeAgent: ManagedAgentStatus = { ...installed, agentId: "opencode", label: "OpenCode" };
  const openCodeRows = Object.entries(fixture.reasons)
    .filter(([, reason]) => reason.agent === "opencode" && reason.text !== "OpenCode binary is not installed")
    .map(([key, reason]) => ({ key, kind: reason.kind, text: reason.text.replace("{path}", reason.example.path ?? "").replace("{version}", reason.example.version ?? ""),
      // Named by key, not read from the kind: a wrong kind in the fixture
      // or the backend must fail here.
      signIn: key === "opencode_no_models" || key === "opencode_starting" }));
  it.each(openCodeRows)("a signed-out OpenCode with $key offers sign-in only when signing in can help", async ({ kind, text, signIn }) => {
    agents = [installed, openCodeAgent];
    adapters = [codex, { ...codex, id: "opencode", label: "OpenCode", available: false, authState: "signed_out", unavailableReason: text, unavailableKind: kind }];
    await render(); await select("OpenCode"); await click("Continue");
    const card = host.querySelector('[data-testid="onboarding-agent-opencode"]')!;
    expect(card.querySelector('[data-testid="onboarding-agent-reason"]')?.textContent).toBe(text);
    expect([...card.querySelectorAll("button")].some(item => item.textContent === "Sign in to OpenCode")).toBe(signIn);
    expect(card.textContent?.includes("cannot start yet")).toBe(!signIn);
    expect([...card.querySelectorAll("button")].some(item => item.textContent === "Check again")).toBe(true);
  });
  it("updates the Codex that Bridge will launch by installing its own current copy", async () => {
    const managedCodex: ManagedAgentStatus = { ...installed, backing: "managed", state: "ready", version: "0.150.0", pinnedVersion: "0.153.4", updateAvailable: true };
    agents = [managedCodex];
    adapters = [{ ...codex, available: false, unavailableReason: "Codex codex-cli 0.150.0 is incompatible with Bridge. Upgrade to Codex 0.153.4 or newer." }];
    const externalUpdate = vi.fn();
    const install = vi.spyOn(bridgeApi, "installManagedAgent").mockImplementation(async () => {
      agents = [{ ...managedCodex, version: "0.153.4", updateAvailable: false }];
      adapters = [codex];
      return { agentId: "codex", kind: "install", outcome: "installed", status: agents[0] };
    });
    await render({ onUpdateCodex: externalUpdate }); await select("Codex"); await click("Continue");
    await click("Update Codex");
    expect(install).toHaveBeenCalledWith("codex");
    expect(externalUpdate).not.toHaveBeenCalled();
    expect(button("Start using Bridge").disabled).toBe(false);
  });

  it.each(openCodeRows.filter(row => row.signIn))("a signed-in OpenCode with $key has nothing to sign in to and says it cannot start yet", async ({ kind, text }) => {
    agents = [installed, openCodeAgent];
    adapters = [codex, { ...codex, id: "opencode", label: "OpenCode", available: false, authState: "signed_in", unavailableReason: text, unavailableKind: kind }];
    await render(); await select("OpenCode"); await click("Continue");
    const card = host.querySelector('[data-testid="onboarding-agent-opencode"]')!;
    expect(card.querySelector('[data-testid="onboarding-agent-reason"]')?.textContent).toBe(text);
    expect([...card.querySelectorAll("button")].some(item => item.textContent?.startsWith("Sign in"))).toBe(false);
    expect(card.textContent).toContain("cannot start yet");
  });
  // The kind decides, not the English: a sentence no pattern knows, sent as
  // cannot_start, takes Sign in away from a signed-out OpenCode.
  it("a signed-out OpenCode with an unknown sentence sent as cannot_start offers no sign-in", async () => {
    const text = "OpenCode stopped for a reason no screen has seen before.";
    agents = [installed, openCodeAgent];
    adapters = [codex, { ...codex, id: "opencode", label: "OpenCode", available: false, authState: "signed_out", unavailableReason: text, unavailableKind: "cannot_start" }];
    await render(); await select("OpenCode"); await click("Continue");
    const card = host.querySelector('[data-testid="onboarding-agent-opencode"]')!;
    expect(card.querySelector('[data-testid="onboarding-agent-reason"]')?.textContent).toBe(text);
    expect([...card.querySelectorAll("button")].some(item => item.textContent?.startsWith("Sign in"))).toBe(false);
    expect(card.textContent).toContain("cannot start yet");
  });
  // A daemon from before the kind sends none (legacy fallback): Codex, Claude
  // Code and OpenCode read as unable to start, the safer answer, except
  // OpenCode's two readiness sentences, which keep Sign in; Cursor and Grok
  // keep Sign in while signed out.
  it.each([
    { id: "opencode", label: "OpenCode", text: "OpenCode has no connected provider models selected", signIn: true },
    { id: "opencode", label: "OpenCode", text: "OpenCode has not finished starting", signIn: true },
    { id: "opencode", label: "OpenCode", text: "OpenCode 1.17.0 is incompatible with Bridge. Upgrade to OpenCode 1.18.3 or newer.", signIn: false },
    { id: "codex", label: "Codex", text: "Codex binary is not installed", signIn: false },
    { id: "cursor", label: "Cursor", text: "Cursor is not signed in; run cursor-agent login", signIn: true },
  ])("with no kind on the wire, a signed-out $label saying $text offers sign-in: $signIn", async ({ id, label, text, signIn }) => {
    agents = [{ ...installed, agentId: id, label }];
    adapters = [{ ...codex, id, label, available: false, authState: "signed_out", unavailableReason: text, models: [] }];
    vi.spyOn(bridgeApi, "prepareAgentSetup").mockImplementation(async () => adapters[0]);
    await render(); await select(label); await click("Continue");
    const card = host.querySelector(`[data-testid="onboarding-agent-${id}"]`)!;
    expect([...card.querySelectorAll("button")].some(item => item.textContent === `Sign in to ${label}`)).toBe(signIn);
    expect(card.textContent?.includes("cannot start yet")).toBe(!signIn);
  });
  it("falls back to the vendor's updater only where Bridge has no Codex build", async () => {
    agents = [{ ...installed, pinnedVersion: undefined }];
    adapters = [{ ...codex, available: false, unavailableReason: "Codex codex-cli 0.150.0 is incompatible with Bridge. Upgrade to Codex 0.153.4 or newer." }];
    const externalUpdate = vi.fn();
    const install = vi.spyOn(bridgeApi, "installManagedAgent");
    await render({ onUpdateCodex: externalUpdate }); await select("Codex"); await click("Continue");
    await click("Update Codex");
    expect(externalUpdate).toHaveBeenCalledOnce();
    expect(install).not.toHaveBeenCalled();
  });

  it("Check again turns a fixed agent ready", async () => {
    // No Codex build for this computer, so Bridge cannot install its own.
    agents = [{ ...installed, pinnedVersion: undefined }];
    adapters = [{ ...codex, available: false, unavailableReason: "Codex codex-cli 0.150.0 is incompatible with Bridge. Upgrade to Codex 0.153.4 or newer." }];
    await render(); await select("Codex"); await click("Continue");
    expect(button("Start using Bridge").disabled).toBe(true);
    // Without a handler there is no Update Codex button to press.
    expect(host.textContent).not.toContain("Update Codex");
    adapters = [codex];
    await act(async () => { [...host.querySelectorAll(`[data-testid="onboarding-agent-codex"] button`)].find(item => item.textContent === "Check again")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); await flush(); });
    expect(host.textContent).toContain("Sign-in found");
    expect(button("Start using Bridge").disabled).toBe(false);
  });
  it("shows why a missing agent cannot run beside its install offer", async () => {
    agents = [installed, missing];
    adapters = [codex, { ...codex, id: "opencode", label: "OpenCode", available: false, authState: "unknown", version: null, unavailableReason: "OpenCode binary is not installed" }];
    await render(); await select("OpenCode"); await click("Continue");
    const card = host.querySelector('[data-testid="onboarding-agent-opencode"]')!;
    expect(card.querySelector('[data-testid="onboarding-agent-reason"]')?.textContent).toBe("OpenCode binary is not installed");
    expect(card.textContent).toContain("Install with Bridge");
  });
});
