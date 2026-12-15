// What Settings' "Your agents" page and the Agents app share: the drafts, the
// saves and the model list behind one preset editor. Both read and write the
// same stored config; neither keeps a copy of its own.

import { useEffect, useMemo, useState } from "react";
import { bridgeApi } from "../../api";
import { errorMessage, friendlyError } from "../../errors";
import type { AdapterDescriptor, AgentDefinition, ConfigState, OpenCodeCatalog } from "../../types";
import type { OpenCodeAdvancedSettings } from "../OpenCodeHarnessSettings";

export function adapterSupportsAgentRole(adapter: AdapterDescriptor, role: string): boolean {
  const supportsSandbox = (mode: "read_only" | "workspace_write") => !adapter.sandboxModes?.length || adapter.sandboxModes.includes(mode);
  if (role === "orchestrator") return adapter.capabilities.includes("briefings") && supportsSandbox("workspace_write");
  if (role === "implementation") return supportsSandbox("workspace_write");
  return supportsSandbox("read_only");
}

export function newAgent(): AgentDefinition {
  return {
    id: "", name: "New agent", description: "", role: "orchestrator", harness: "bridge",
    model: null, effort: "medium", systemPrompt: "", enabled: true, isDefault: false,
    isBuiltIn: false, createdAt: "", updatedAt: "",
  };
}

/** Every model a chat or preset can be pointed at. OpenCode's come from its
 *  live catalog, so they are asked for once on mount. */
export function useModelOptions(adapters: AdapterDescriptor[], config: ConfigState | undefined) {
  const [openCodeCatalog, setOpenCodeCatalog] = useState<OpenCodeCatalog>();
  const [openCodeDiscoveryError, setOpenCodeDiscoveryError] = useState<string>();
  useEffect(() => {
    if (openCodeCatalog || openCodeDiscoveryError) return;
    let active = true;
    bridgeApi.refreshOpenCodeCatalog()
      .then(catalog => { if (active) setOpenCodeCatalog(catalog); })
      .catch(error => { if (active) setOpenCodeDiscoveryError(errorMessage(error)); });
    return () => { active = false; };
  }, [openCodeCatalog, openCodeDiscoveryError]);
  const modelOptions = useMemo(() => {
    const staticOptions = adapters.filter(item => item.available && item.id !== "opencode").flatMap(adapter => adapter.models.map(model => ({ adapter: adapter.id, id: model.id, label: `${adapter.label} · ${model.label}` })));
    const stored = (config?.harnesses.find(item => item.id === "opencode")?.advanced ?? {}) as OpenCodeAdvancedSettings;
    const visible = new Set(stored.visibleModels ?? []);
    const openCodeOptions = openCodeCatalog?.providers.flatMap(provider => provider.connected ? provider.models.filter(model => visible.size === 0 || visible.has(model.id)).map(model => ({ adapter: "opencode", id: model.id, label: `${provider.name} · ${model.label}` })) : []) ?? [];
    return [...staticOptions, ...openCodeOptions];
  }, [adapters, openCodeCatalog, config]);
  return { modelOptions, openCodeCatalog, setOpenCodeCatalog, openCodeDiscoveryError, setOpenCodeDiscoveryError };
}

/**
 * One preset being edited. Drafts are keyed by preset id ("" is the one being
 * created) and kept apart from `openId`, so leaving the page and coming back
 * lands on the list without throwing away what was typed.
 */
export function usePresetEditor({ config, onConfig, onSaved, setBusy, onError }: {
  config: ConfigState | undefined;
  onConfig: (next: ConfigState) => void;
  onSaved?: () => void;
  setBusy: (busy: boolean) => void;
  onError: (message: string) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, AgentDefinition>>({});
  const [openId, setOpenId] = useState<string | null>(null);
  const drop = (id: string) => setDrafts(current => { const next = { ...current }; delete next[id]; return next; });

  /** Throws on failure so the caller can decide between a Saved flash and an
   *  error: a page that swallowed this would flash "Saved" on a refusal. */
  const save = async (next: AgentDefinition) => {
    setBusy(true);
    try {
      const stored = await bridgeApi.saveAgentConfig(next);
      onConfig(stored);
      const saved = stored.agents.find(item => item.id === next.id) ?? stored.agents.find(item => item.name === next.name);
      // The draft is spent: the stored record is now the truth for this preset,
      // and a newly created one moves from the "" slot to its real id.
      drop(next.id ?? "");
      if (saved) setOpenId(saved.id ?? "");
      onSaved?.();
    } finally { setBusy(false); }
  };

  const remove = async (agent: AgentDefinition) => {
    const verb = agent.isBuiltIn ? "Reset" : "Delete";
    if (!window.confirm(`${verb} ${agent.name}?`)) return;
    setBusy(true);
    try {
      const stored = await bridgeApi.deleteAgentConfig(agent.id ?? "");
      onConfig(stored);
      drop(agent.id ?? "");
      // A deleted preset has no detail page left to sit on; a reset one is
      // reloaded from what the host returned.
      setOpenId(stored.agents.find(item => item.id === agent.id)?.id ?? null);
      onSaved?.();
    } catch (error) { onError(friendlyError(error, `Couldn't ${verb.toLowerCase()} ${agent.name}.`)); } finally { setBusy(false); }
  };

  const makeDefault = async (agent: AgentDefinition) => {
    setBusy(true);
    try {
      onConfig(await bridgeApi.setDefaultAgent(agent.id ?? ""));
      drop(agent.id ?? "");
      onSaved?.();
    } catch (error) { onError(friendlyError(error, `Couldn't make ${agent.name} the default.`)); } finally { setBusy(false); }
  };

  return {
    /** The preset on screen, or undefined on the list. */
    draft: openId === null ? undefined : drafts[openId] ?? config?.agents.find(item => item.id === openId),
    open: (id: string) => setOpenId(id),
    close: () => setOpenId(null),
    create: () => { setDrafts(current => ({ ...current, "": newAgent() })); setOpenId(""); },
    change: (next: AgentDefinition) => setDrafts(current => ({ ...current, [next.id ?? ""]: next })),
    /** Forget every draft: the whole configuration was reset. */
    clear: () => { setDrafts({}); setOpenId(null); },
    save, remove, makeDefault,
  };
}

export type PresetEditor = ReturnType<typeof usePresetEditor>;
