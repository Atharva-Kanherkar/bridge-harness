// Presets: the agent definitions, as a list and one detail page each. Settings
// and the Agents app both draw them from here; each brings its own page frame.
//
// Saving follows the screen's one rule, with one carve-out that the rule
// implies rather than contradicts: a preset that has never been saved has no
// stored record to write one field into, so on a new preset every control
// dirties the draft and the bar reads "Create agent". On an existing preset,
// switches and selects write the stored record with exactly one field replaced.

import { useMemo } from "react";
import { Code2, FilePenLine, ListChecks, ListTree, Network, Plus, Search, type LucideIcon } from "lucide-react";
import type { AdapterDescriptor, AgentDefinition, AgentRole, ReasoningEffort } from "../../types";
import { harnessLabel } from "../../utils";
import { HarnessMark } from "../harnessMarks";
import { friendlyError } from "../../errors";
import { ListRow } from "@/components/ui/list-row";
import {
  Field, GhostButton, SaveBar, Select, SettingsBlockRow, SettingsGroup, SettingsLinks, SettingsPage, SettingsRow,
  StatusPill, Switch, TextArea, TextButton, useSavedFlash,
} from "./kit";
import { adapterSupportsAgentRole, type PresetEditor } from "./agentPresets";
import { PAGES } from "./sections";
import type { ModelOption } from "./HarnessesPage";

const ROLES: { id: AgentRole; label: string; icon: LucideIcon }[] = [
  { id: "orchestrator", label: "Main chat", icon: Network }, { id: "research", label: "Research", icon: Search },
  { id: "implementation", label: "Write code", icon: Code2 }, { id: "verification", label: "Check results", icon: ListChecks },
  { id: "planning", label: "Planning", icon: ListTree }, { id: "documentation", label: "Write documentation", icon: FilePenLine },
];
const EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

/** One preset in a list: what it does, who runs it, and its state. */
export function PresetRow({ agent, onOpen }: { agent: AgentDefinition; onOpen: () => void }) {
  const role = ROLES.find(item => item.id === agent.role);
  return <ListRow
    icon={role?.icon ?? Network}
    title={agent.name}
    openLabel={`Edit ${agent.name}`}
    description={[agent.isBuiltIn ? "Built in" : role?.label ?? agent.role, agent.harness === "bridge" ? "Bridge chooses the model" : harnessLabel(agent.harness)].join(" · ")}
    onOpen={onOpen}
    end={<>
      {agent.isDefault && <span>Default</span>}
      {!agent.enabled && <StatusPill>Off</StatusPill>}
    </>}
  />;
}

/** What a preset's page says under its name. */
export function presetDescription(draft: AgentDefinition): string {
  return draft.id && draft.isBuiltIn ? "Built-in Bridge role. Reset restores its original instructions and choices." : "Your agent. You can delete it at any time.";
}

/** Make default, and Delete or Reset, for a preset that has been saved. */
export function PresetActions({ draft, busy, editor }: { draft: AgentDefinition; busy: boolean; editor: PresetEditor }) {
  if (!draft.id) return null;
  return <>
    {draft.role === "orchestrator" && !draft.isDefault && <TextButton disabled={busy || !draft.enabled} onClick={() => void editor.makeDefault(draft)}>Make default</TextButton>}
    <TextButton tone="destructive" disabled={busy} onClick={() => void editor.remove(draft)}>{draft.isBuiltIn ? "Reset" : "Delete"}</TextButton>
  </>;
}

export function PresetsPage({ agents, adapters, modelOptions, busy, editor, onError }: {
  agents: AgentDefinition[];
  adapters: AdapterDescriptor[];
  modelOptions: ModelOption[];
  busy: boolean;
  editor: PresetEditor;
  onError: (message: string) => void;
}) {
  const { draft } = editor;
  if (draft) return <SettingsPage
    title={draft.id ? draft.name : "New agent"}
    breadcrumb={[{ label: PAGES.agents.label, onClick: editor.close }, { label: draft.id ? draft.name : "New agent" }]}
    description={presetDescription(draft)}
    action={<PresetActions draft={draft} busy={busy} editor={editor} />}
  >
    <PresetForm draft={draft} stored={agents.find(item => item.id === draft.id)} adapters={adapters} modelOptions={modelOptions} busy={busy} editor={editor} onError={onError} />
  </SettingsPage>;

  const mine = agents.filter(agent => !agent.isBuiltIn);
  const builtIn = agents.filter(agent => agent.isBuiltIn);
  return <SettingsPage
    title={PAGES.agents.label}
    description="Save a model and instructions you want to reuse. Start a new chat with one from the agent menu, or type # in a chat."
    action={<GhostButton onClick={editor.create}><Plus aria-hidden="true" />New agent</GhostButton>}
  >
    {mine.length > 0 && <SettingsGroup anchor="your-agents" label="Personal" note={`${mine.length} total`}>
      {mine.map(agent => <PresetRow key={agent.id} agent={agent} onOpen={() => editor.open(agent.id ?? "")} />)}
    </SettingsGroup>}
    <SettingsGroup anchor={mine.length === 0 ? "your-agents" : undefined} label="Built in" note={`${builtIn.length} from Bridge`}>
      {builtIn.map(agent => <PresetRow key={agent.id} agent={agent} onOpen={() => editor.open(agent.id ?? "")} />)}
    </SettingsGroup>
    <SettingsLinks pages={["codingAgents", "models"]} />
  </SettingsPage>;
}

export function PresetForm({ draft, stored, adapters, modelOptions, busy, editor, onError }: {
  draft: AgentDefinition;
  stored?: AgentDefinition;
  adapters: AdapterDescriptor[];
  modelOptions: ModelOption[];
  busy: boolean;
  editor: PresetEditor;
  onError: (message: string) => void;
}) {
  const { change: onDraft, save: onSave, close: onBack } = editor;
  const supportsRole = adapterSupportsAgentRole;
  const [isFlashed, flash] = useSavedFlash();
  const isNew = !draft.id;
  const dirty = isNew || !stored
    || draft.name !== stored.name
    || draft.description !== stored.description
    || draft.systemPrompt !== stored.systemPrompt;

  const harnessOptions = useMemo(() => [
    { value: "bridge", label: "Bridge chooses", lead: <HarnessMark harness="bridge" size={12} /> },
    ...adapters.filter(adapter => supportsRole(adapter, draft.role)).map(adapter => ({
      value: adapter.id,
      label: adapter.label,
      lead: <HarnessMark harness={adapter.id} size={12} />,
    })),
  ], [adapters, supportsRole, draft.role]);

  const models = useMemo(
    () => modelOptions.filter(option => option.adapter === draft.harness).map(option => ({ value: option.id, label: option.label })),
    [modelOptions, draft.harness],
  );

  /**
   * A switch or select on an existing preset persists at once, writing the
   * stored record with one field replaced so an unsaved name never rides along.
   * On a preset with no id there is nothing to write into, so it only drafts.
   */
  const set = (patch: Partial<AgentDefinition>, key: string) => {
    onDraft({ ...draft, ...patch });
    if (isNew || !stored) return;
    void onSave({ ...stored, ...patch }).then(() => flash(key)).catch(error =>
      onError(friendlyError(error, "Couldn't save the agent.")));
  };

  return <>
    <SettingsGroup label="Setup">
      <SettingsRow
        label="Enabled"
        saved={isFlashed("enabled")}
        control={<Switch
          label="Setup enabled"
          checked={draft.enabled}
          disabled={busy}
          onChange={next => set({ enabled: next }, "enabled")}
        />}
      />
      <SettingsRow
        label="Name"
        control={<Field label="Setup name" value={draft.name} disabled={busy} onChange={value => onDraft({ ...draft, name: value })} />}
      />
      <SettingsRow
        label="Description"
        control={<Field label="Setup description" value={draft.description ?? ""} disabled={busy} onChange={value => onDraft({ ...draft, description: value })} />}
      />
      <SettingsRow
        label="What it does"
        saved={isFlashed("role")}
        control={<Select
          label="What this agent does"
          value={draft.role}
          disabled={busy}
          width="w-44"
          options={ROLES.map(role => ({ value: role.id, label: role.label }))}
          onChange={value => {
            const role = value as AgentRole;
            // A runtime that cannot take the new role falls back to Bridge,
            // rather than being left naming a role it will refuse.
            const current = adapters.find(adapter => adapter.id === draft.harness);
            const keeps = draft.harness === "bridge" || (current && supportsRole(current, role));
            set({ role, harness: keeps ? draft.harness : "bridge", model: keeps ? draft.model : null }, "role");
          }}
        />}
      />
    </SettingsGroup>

    <SettingsGroup label="Coding agent & model">
      <SettingsRow
        label="Coding agent"
        saved={isFlashed("harness")}
        control={<Select
          label="Coding agent for this agent"
          value={draft.harness}
          disabled={busy}
          options={harnessOptions}
          onChange={value => set({ harness: value as AgentDefinition["harness"], model: null }, "harness")}
        />}
      />
      <SettingsRow
        label="Model"
        saved={isFlashed("model")}
        control={<Select
          label="Model for this agent"
          value={draft.model ?? ""}
          disabled={busy || draft.harness === "bridge"}
          options={[{ value: "", label: "Provider default" }, ...models]}
          onChange={value => set({ model: value || null }, "model")}
        />}
      />
      <SettingsRow
        label="Thinking level"
        saved={isFlashed("effort")}
        control={<Select
          label="Thinking level for this agent"
          value={draft.effort}
          disabled={busy}
          width="w-40"
          options={EFFORTS.map(value => ({ value, label: value }))}
          onChange={value => set({ effort: value as ReasoningEffort }, "effort")}
        />}
      />
    </SettingsGroup>

    <SettingsGroup label="Custom instructions" note="Used with this agent. Permissions still apply.">
      <SettingsBlockRow>
        <TextArea
          label="Instructions for this agent"
          value={draft.systemPrompt ?? ""}
          placeholder="Describe how you want this agent to work…"
          onChange={value => onDraft({ ...draft, systemPrompt: value })}
        />
      </SettingsBlockRow>
    </SettingsGroup>

    <SaveBar
      dirty={dirty}
      saving={busy}
      canSave={draft.name.trim().length > 0}
      label={isNew ? "New agent" : "Unsaved changes"}
      saveLabel={isNew ? "Create agent" : "Save"}
      onSave={() => void onSave(draft).catch(error => onError(friendlyError(error, isNew ? "Couldn't create the agent." : "Couldn't save the agent.")))}
      onDiscard={() => (isNew || !stored) ? onBack() : onDraft(structuredClone(stored))}
    />
  </>;
}
