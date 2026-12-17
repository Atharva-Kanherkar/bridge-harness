// The Agents app: the person's saved agents and Bridge's own, in one list.
// Opening one shows the same editor as Settings > Your agents, on the same
// stored config. Coding agents and models stay in Settings, one link away.

import { useEffect, useState } from "react";
import { ChevronRight, Plus, SearchX, Settings2 } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { AdapterDescriptor, ConfigState } from "../types";
import { AppScreen } from "./AppScreen";
import { PresetActions, PresetForm, PresetRow, presetDescription } from "./settings/PresetsPage";
import { useModelOptions, usePresetEditor } from "./settings/agentPresets";
import { AppTabs } from "@/components/ui/app-tabs";
import { Button } from "@/components/ui/button";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { SearchReveal } from "@/components/ui/search-reveal";
import { SkeletonRows } from "@/components/ui/skeleton";

type Show = "all" | "personal" | "builtIn";

export function AgentsScreen({ adapters, onOpenSettings, onError }: {
  adapters: AdapterDescriptor[];
  /** Opens Settings on Coding agents. */
  onOpenSettings: () => void;
  onError: (message: string) => void;
}) {
  const [config, setConfig] = useState<ConfigState>();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState<Show>("all");
  const [query, setQuery] = useState("");
  const { modelOptions } = useModelOptions(adapters, config);
  const editor = usePresetEditor({ config, onConfig: setConfig, setBusy, onError });

  useEffect(() => {
    let active = true;
    bridgeApi.configState()
      .then(next => { if (active) { setConfig(next); setFailure(undefined); } })
      .catch(error => { if (active) setFailure(friendlyError(error, "Couldn't load your agents.")); });
    return () => { active = false; };
  }, [attempt]);

  const create = <Button onClick={editor.create} disabled={!config}><Plus aria-hidden="true" />New agent</Button>;
  const { draft } = editor;
  if (draft && config) {
    const name = draft.id ? draft.name : "New agent";
    return <AppScreen app="agents" crumbs={[{ label: "All agents", onClick: editor.close }, { label: name }]} actions={<PresetActions draft={draft} busy={busy} editor={editor} />}>
      <div className="@container/settings max-w-204">
        <ScreenHeading title={name} description={presetDescription(draft)} className="mb-7" />
        <div className="space-y-9">
          <PresetForm draft={draft} stored={config.agents.find(item => item.id === draft.id)} adapters={adapters} modelOptions={modelOptions} busy={busy} editor={editor} onError={onError} />
        </div>
      </div>
    </AppScreen>;
  }

  const agents = config?.agents ?? [];
  const personal = agents.filter(agent => !agent.isBuiltIn);
  const needle = query.trim().toLowerCase();
  const shown = (show === "personal" ? personal : show === "builtIn" ? agents.filter(agent => agent.isBuiltIn) : [...personal, ...agents.filter(agent => agent.isBuiltIn)])
    .filter(agent => !needle || `${agent.name} ${agent.description ?? ""} ${agent.role} ${agent.harness}`.toLowerCase().includes(needle));
  return <AppScreen app="agents" actions={create}>
    <ScreenHeading title="Your agents" description="Save a model and instructions, then type # in a chat to use them." className="mb-4" />
    <AppTabs label="Show agents" value={show} onChange={setShow} className="mb-1" tabs={[
      { value: "all", label: "All", count: config ? agents.length : undefined },
      { value: "personal", label: "Personal", count: config ? personal.length : undefined },
      { value: "builtIn", label: "Built in" },
    ]} end={<SearchReveal label="Search agents" value={query} onChange={setQuery} />} />
    {failure && !config
      ? <PaneState icon={APP_GLYPHS.agents} role="alert" title="Agents didn't load" action={<Button variant="outline" onClick={() => { setFailure(undefined); setAttempt(value => value + 1); }}>Try again</Button>}>{failure}</PaneState>
      : !config
      ? <SkeletonRows label="Loading agents" rows={6} lead="icon" trailing />
      : shown.length > 0
      ? shown.map(agent => <PresetRow key={agent.id} agent={agent} onOpen={() => editor.open(agent.id ?? "")} />)
      : needle
      ? <PaneState icon={SearchX} title="No agents match your search" action={<Button variant="outline" onClick={() => { setQuery(""); setShow("all"); }}>Show all agents</Button>} />
      : <PaneState icon={APP_GLYPHS.agents} title="No agents of your own yet" action={<Button variant="outline" onClick={editor.create}><Plus aria-hidden="true" />New agent</Button>}>Create one when you want to reuse a model and instructions. Bridge's own are under Built in.</PaneState>}
    <Button variant="ghost" className="mt-6 -ml-3" onClick={onOpenSettings}><Settings2 aria-hidden="true" />Manage coding agents and models in Settings<ChevronRight aria-hidden="true" /></Button>
  </AppScreen>;
}
