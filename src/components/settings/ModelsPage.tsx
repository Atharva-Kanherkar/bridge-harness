// Models: one row per role profile, expanded in place.
//
// Six profiles laid out as six-field grids made the page a wall of selects with
// no way to see, at a glance, what each role was actually set to. A row now
// states the answer ("Codex · GPT-5 · high") and opens to the controls that
// produced it, so scanning and editing are different acts.
//
// Every control here persists on change: there is no text on this page, so
// there is no save bar and no header Save. Each write sends the whole profile
// list, because `saveModelProfiles` takes the set, and the one row that changed
// is the only one that differs from what was stored.

import { useState } from "react";
import { RefreshCw as ArrowsClockwise } from "lucide-react";
import {
  advertisedEfforts, availableModelOptions, isOrchestratorPurpose, normalizedEffort,
  profileLabels, profilePurposes,
} from "../../modelProfiles";
import type { AdapterDescriptor, ModelProfileDraft, ProfilePurpose, ReasoningEffort } from "../../types";
import { HarnessMark } from "../harnessMarks";
import { useAppOn } from "../../apps/store";
import { friendlyError } from "../../errors";
import { BenchProofSetting } from "./BenchProofSetting";
import { PAGES } from "./sections";
import {
  GhostButton, Segmented, Select, SettingsGroup, SettingsLinks, SettingsPage, SettingsRow, StatusPill, Switch, useSavedFlash,
} from "./kit";

const VERIFICATION: ProfilePurpose[] = ["reviewer", "evaluator"];

const GROUPS: { label: string; anchor: string; note: string; includes: (purpose: ProfilePurpose) => boolean }[] = [
  { label: "Your chats", anchor: "your-chats-models", note: "The model you talk to", includes: isOrchestratorPurpose },
  {
    label: "Background tasks",
    anchor: "background-models",
    note: "Bridge chooses an agent suited to each task",
    includes: purpose => !isOrchestratorPurpose(purpose) && !VERIFICATION.includes(purpose),
  },
  {
    label: "Verification",
    anchor: "verification-models",
    note: "Models that check the work",
    includes: purpose => VERIFICATION.includes(purpose),
  },
];

export function ModelsPage({ profiles, adapters, version, busy, onSave, onRefreshCatalogs, onError }: {
  profiles: ModelProfileDraft[];
  adapters: AdapterDescriptor[];
  version: number | string | null;
  busy: boolean;
  onSave: (profiles: ModelProfileDraft[]) => Promise<void>;
  onRefreshCatalogs: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [expanded, setExpanded] = useState<ProfilePurpose | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [isFlashed, flash] = useSavedFlash();
  const benchOn = useAppOn("bench");
  const options = availableModelOptions(adapters);
  const stale = adapters.filter(adapter => adapter.modelCatalog?.stale || adapter.modelCatalog?.lastError);

  const update = (purpose: ProfilePurpose, patch: Partial<ModelProfileDraft>) => {
    const next = profiles.map(profile => profile.purpose === purpose ? { ...profile, ...patch } : profile);
    void onSave(next).then(() => flash(purpose)).catch(error =>
      onError(friendlyError(error, "Couldn't save the model choice.")));
  };

  const refresh = async () => {
    setRefreshing(true);
    try { await onRefreshCatalogs(); }
    catch (error) { onError(friendlyError(error, "Couldn't refresh the model lists.")); }
    finally { setRefreshing(false); }
  };

  return <SettingsPage
    title={PAGES.models.label}
    description="Choose models for your chats and the tasks Bridge runs for you. These task choices take priority over an agent's defaults."
    action={<StatusPill>{version ? "Saved preferences" : "Default preferences"}</StatusPill>}
  >
    {GROUPS.map(group => {
      const rows = profiles.filter(profile => group.includes(profile.purpose));
      if (rows.length === 0) return null;
      return <SettingsGroup key={group.label} anchor={group.anchor} label={group.label} note={group.note}>
        {rows.map(profile => <ProfileRow
          key={profile.purpose}
          profile={profile}
          options={options}
          busy={busy}
          saved={isFlashed(profile.purpose)}
          expanded={expanded === profile.purpose}
          onToggle={() => setExpanded(current => current === profile.purpose ? null : profile.purpose)}
          onUpdate={patch => update(profile.purpose, patch)}
        />)}
      </SettingsGroup>;
    })}

    <SettingsGroup anchor="model-catalog" label="Available models" note="Model lists reported by your coding agents">
      {adapters.filter(adapter => adapter.available).map(adapter => {
        const catalog = adapter.modelCatalog;
        const isStale = catalog?.stale || catalog?.lastError;
        return <SettingsRow
          key={adapter.id}
          lead={<HarnessMark harness={adapter.id} size={14} />}
          label={adapter.label}
          description={catalog?.lastError
            ? friendlyError(catalog.lastError, `Couldn't read ${adapter.label}'s model list.`)
            : (catalog?.source === "last_known_good" ? "Using the last successful model list" : `${adapter.models.length} models`)}
          control={isStale
            ? <>
                <StatusPill tone="warning">Needs refresh</StatusPill>
                <GhostButton busy={refreshing} disabled={refreshing} onClick={() => void refresh()}>
                  <ArrowsClockwise size={12} strokeWidth={1.7} aria-hidden="true" />Retry
                </GhostButton>
              </>
            : <StatusPill tone="success">Up to date</StatusPill>}
        />;
      })}
      {stale.length === 0 && adapters.every(adapter => !adapter.available) && <SettingsRow label="No coding agent is available yet." />}
    </SettingsGroup>
    {benchOn && <BenchProofSetting />}
    <SettingsLinks pages={["codingAgents", "agents"]} />
  </SettingsPage>;
}

function ProfileRow({ profile, options, busy, saved, expanded, onToggle, onUpdate }: {
  profile: ModelProfileDraft;
  options: ReturnType<typeof availableModelOptions>;
  busy: boolean;
  saved: boolean;
  expanded: boolean;
  onToggle: () => void;
  onUpdate: (patch: Partial<ModelProfileDraft>) => void;
}) {
  const selected = options.find(option => option.value === `${profile.provider}:${profile.model}`);
  const orchestrator = isOrchestratorPurpose(profile.purpose);
  const selectionMode = profile.selectionMode ?? (profile.pinned ? "pinned" : "track_standard");
  // A model with no advertised effort levels has no thinking knob (Claude Haiku,
  // for one): show the levels it does advertise, or hide the control.
  const efforts = advertisedEfforts(selected?.model);
  const modelOptions = options.map(option => ({
    value: option.value,
    label: `${option.adapter.label} · ${option.model.label}`,
    lead: <HarnessMark harness={option.adapter.id} size={12} />,
  }));

  return <div>
    <SettingsRow
      lead={<HarnessMark harness={profile.provider} size={14} />}
      label={profile.purpose in profileLabels ? profileLabels[profile.purpose] : profile.purpose}
      description={`${selected?.adapter.label ?? profile.provider} · ${selected?.model.label ?? profile.model}${efforts.length > 0 ? ` · ${profile.effort}` : ""}`}
      saved={saved}
      onOpen={onToggle}
      openLabel={`${profileLabels[profile.purpose]} settings`}
      expanded={expanded}
      adornment={!orchestrator && <StatusPill tone={selectionMode === "pinned" ? "info" : "neutral"}>
          {selectionMode === "pinned" ? "Specific model" : "Automatic"}
        </StatusPill>}
    />
    {expanded && <div className="border-t border-border bg-popover/40">
      {orchestrator
        ? <>
            <SettingsRow
              label="Model"
              description="Choose a model reported by your coding agents. Background tasks keep their own model choices."
              control={<Select
                label={`${profileLabels[profile.purpose]} model`}
                value={`${profile.provider}:${profile.model}`}
                disabled={busy}
                options={modelOptions}
                onChange={value => {
                  const option = options.find(candidate => candidate.value === value);
                  if (!option) return;
                  onUpdate({
                    provider: option.adapter.id,
                    model: option.model.id,
                    effort: normalizedEffort(profile.effort, option.model),
                    selectionMode: "pinned",
                    pinned: true,
                    learningEnabled: false,
                  });
                }}
              />}
            />
            {efforts.length > 0 && <SettingsRow
              label="Thinking"
              control={<Select
                label={`${profileLabels[profile.purpose]} thinking`}
                value={profile.effort}
                disabled={busy}
                width="w-40"
                options={efforts.map(effort => ({ value: effort, label: effort }))}
                onChange={value => onUpdate({ effort: value as ReasoningEffort })}
              />}
            />}
          </>
        : <>
            <SettingsRow
              label="How Bridge chooses a model"
              description={selectionMode === "pinned"
                ? "Uses the coding agent and model selected below. If unavailable, Bridge tries the backup choice."
                : "Bridge chooses an available model suited to this task and may change it over time."}
              control={<Segmented
                label={`${profileLabels[profile.purpose]} model choice`}
                value={selectionMode}
                disabled={busy}
                options={[{ value: "track_standard", label: "Automatic" }, { value: "pinned", label: "Specific model" }]}
                onChange={value => {
                  const mode = value as "track_standard" | "pinned";
                  onUpdate({
                    selectionMode: mode,
                    pinned: mode === "pinned",
                    learningEnabled: mode === "pinned" ? false : profile.learningEnabled,
                  });
                }}
              />}
            />
            <SettingsRow
              label="Coding agent and model"
              description="Choosing a model switches this task to Use a specific model."
              control={<Select
                label={`${profileLabels[profile.purpose]} model`}
                value={`${profile.provider}:${profile.model}`}
                disabled={busy}
                options={modelOptions}
                onChange={value => {
                  if (value === `${profile.provider}:${profile.model}`) return;
                  const option = options.find(candidate => candidate.value === value);
                  if (option) onUpdate({ provider: option.adapter.id, model: option.model.id,
                    effort: normalizedEffort(profile.effort, option.model), selectionMode: "pinned",
                    pinned: true, learningEnabled: false });
                }}
              />}
            />
            <SettingsRow
              label="Thinking level"
              control={<Select
                label={`${profileLabels[profile.purpose]} effort`}
                value={profile.effort}
                disabled={busy}
                width="w-40"
                options={(["low", "medium", "high", "xhigh"] as ReasoningEffort[]).map(effort => ({ value: effort, label: effort }))}
                onChange={value => onUpdate({ effort: value as ReasoningEffort })}
              />}
            />
            <SettingsRow
              label="Backup choice"
              control={<Select
                label={`${profileLabels[profile.purpose]} fallback`}
                value={profile.fallbackPurpose ?? ""}
                disabled={busy}
                options={[
                  { value: "", label: "Default model" },
                  ...profilePurposes.filter(purpose => purpose !== profile.purpose).map(purpose => ({ value: purpose, label: profileLabels[purpose] })),
                ]}
                onChange={value => onUpdate({ fallbackPurpose: (value || null) as ProfilePurpose | null })}
              />}
            />
            <SettingsRow
              label="Cost preference"
              control={<Segmented
                label={`${profileLabels[profile.purpose]} cost preference`}
                value={profile.budgetPreference ?? ""}
                disabled={busy}
                options={[
                  { value: "", label: "Balanced" },
                  { value: "economy", label: "Lower cost" },
                  { value: "quality", label: "Quality" },
                ]}
                onChange={value => onUpdate({ budgetPreference: value || null })}
              />}
            />
            <SettingsRow
              label="Response speed"
              control={<Segmented
                label={`${profileLabels[profile.purpose]} response speed`}
                value={profile.latencyPreference ?? ""}
                disabled={busy}
                options={[
                  { value: "", label: "Balanced" },
                  { value: "fast", label: "Faster" },
                  { value: "patient", label: "Can wait" },
                ]}
                onChange={value => onUpdate({ latencyPreference: value || null })}
              />}
            />
            <SettingsRow
              label="Use past task results"
              description="Bridge can use past task results to compare suitable models for this task. File access and approvals stay the same."
              control={<Switch
                label={`${profileLabels[profile.purpose]} use past task results`}
                checked={profile.learningEnabled}
                disabled={busy || selectionMode === "pinned"}
                onChange={next => onUpdate({ learningEnabled: next })}
              />}
            />
          </>}
    </div>}
  </div>;
}
