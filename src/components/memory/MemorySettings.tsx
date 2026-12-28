import { useState } from "react";
import { ScreenHeading } from "@/components/ui/screen";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { AdapterDescriptor, MemoryModelSource } from "../../types";
import { harnessLabel } from "../../utils";
import { Segmented, Select, SettingsGroup, SettingsRow, Switch } from "../settings/kit";
import { relative } from "../UsageInsights";
import { count } from "./model";
import type { useMemoryData } from "./useMemoryData";

/** Where the memory model came from: the tail of the sentence naming it. */
const MODEL_SOURCE: Record<MemoryModelSource, string> = {
  user: "your pick",
  chat_default: "your new-chat model",
  standard: "Bridge's standard choice",
};

/** A model's label from the adapter list, else its id, else the harness default. */
function modelLabel(adapters: AdapterDescriptor[], harness: string, model?: string | null): string {
  const adapter = adapters.find(item => item.id === harness);
  if (!model) return `${adapter?.label ?? harnessLabel(harness)}'s default model`;
  return adapter?.models.find(item => item.id === model)?.label ?? model;
}

/** What Bridge does once a chat goes quiet. */
const MODES = [
  { value: "remember", label: "Manual", says: "Nothing is saved unless you ask, from a chat's menu or with Learn from a chat under Taste. What you have stays on." },
  { value: "propose", label: "Review first", says: "Bridge reads the chat, and each new memory waits for your yes." },
  { value: "auto_apply", label: "Automatic", says: "Bridge saves memories for you overnight: only what cites your own words, will still be true later and fits what you already told it. You can undo each one. The rest wait for you." },
] as const;

const EXPIRY = [3, 7, 14, 30].map(days => ({ value: String(days), label: `After ${days} days` }));
const RETIRE = [...[30, 90, 180].map(days => ({ value: String(days), label: `After ${days} days` })), { value: "never", label: "Never" }];
/** Every list here is as wide, so their carets stand in one column. */
const WIDTH = "w-full @min-[440px]/settings:w-56";

/** What Bridge remembers, and when. Built like a Settings page. */
export function MemorySettings({ memory, adapters, onError }: { memory: ReturnType<typeof useMemoryData>; adapters: AdapterDescriptor[]; onError: (message: string) => void }) {
  const { data, capabilities, load, patch, wroteModel } = memory;
  const [busy, setBusy] = useState(false);
  // A harness picked with no model yet. The lists otherwise always show the
  // stored pin, so one changed or cleared elsewhere shows on the next read.
  const [draft, setDraft] = useState<string | null>(null);

  const act = async (work: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    try { await work(); } catch (error) { onError(friendlyError(error, fallback)); } finally { setBusy(false); }
  };
  const saveRetention = (proposalDays: number, retireDays: number | null) => act(async () => patch({ retention: await bridgeApi.setRetentionSettings(proposalDays, retireDays) }), "Couldn't save the clean-up settings.");
  /** Stores a pin, or clears it with neither half, and shows what is stored. */
  const saveModel = (harness?: string, model?: string) => act(async () => {
    try { wroteModel(harness && model ? await bridgeApi.setMemoryModel(harness, model) : await bridgeApi.setMemoryModel()); } finally { setDraft(null); }
  }, "Couldn't change the memory model.");
  // A pin names both halves: a harness alone is a draft until a model is chosen.
  const pickHarness = (harness: string) => {
    if (harness) setDraft(harness);
    else if (data.model?.pinned) void saveModel();
    else setDraft(null);
  };

  const { settings, retention, model, injection, nightly } = data;
  const mode = settings?.mode ?? "";
  const harness = draft ?? model?.pinned?.harness ?? "";
  const pinned = draft === null ? model?.pinned?.model ?? "" : "";
  const run = settings?.lastRun;

  return <div className="@container/settings max-w-170 animate-page-enter">
    <ScreenHeading title="Memory settings" description="What Bridge remembers, and when." />
    <div className="space-y-9">
      <SettingsGroup label="In chats">
        <SettingsRow label="Use memory in new chats" description={injection === false ? "New chats start knowing nothing about you." : "New chats start with what Bridge knows."}
          control={<Switch label="Use memory in new chats" checked={injection ?? true} disabled={busy || injection === undefined}
            onChange={next => void act(async () => { patch({ injection: (await bridgeApi.setMemoryInjection(next)).enabled }); load(); }, "Couldn't change whether new chats use memory.")} />} />
      </SettingsGroup>
      <SettingsGroup label="Saving">
        <SettingsRow label="When a chat goes quiet" description={MODES.find(item => item.value === mode)?.says}
          control={<Segmented label="When a chat goes quiet" value={mode} disabled={busy || !settings} options={MODES}
            onChange={next => void act(async () => patch({ settings: await bridgeApi.updateExtractionSettings(next) }), "Couldn't change how memories are saved.")} />} />
        <SettingsRow label="Memory model" description={<>
            Reads your chats and does the nightly clean-up.
            {model && (model.resolved
              ? <span className="block" data-testid="memory-model-source">Using {modelLabel(adapters, model.resolved.harness, model.resolved.model)}, {MODEL_SOURCE[model.resolved.source]}.</span>
              : <span className="block text-warning">Nothing can run: none of these can answer without tools. Pick a Claude model.</span>)}
            {model?.skipped.map(skip => <span className="block" key={`${skip.source}:${skip.harness}`}>Skipped {modelLabel(adapters, skip.harness, skip.model)}, {MODEL_SOURCE[skip.source]}: {skip.reason}.</span>)}
          </>}
          control={<div className="flex w-full flex-col gap-2 @min-[440px]/settings:w-auto">
            <Select label="Memory harness" width={WIDTH} value={harness} disabled={busy} onChange={pickHarness}
              options={[{ value: "", label: "My new-chat model" }, ...adapters.map(adapter => ({ value: adapter.id, label: adapter.label }))]} />
            {harness && <Select label="Memory model" width={WIDTH} value={pinned} placeholder="Choose a model" disabled={busy} onChange={next => { if (next) void saveModel(harness, next); }}
              options={(adapters.find(adapter => adapter.id === harness)?.models ?? []).map(item => ({ value: item.id, label: item.label ?? item.id }))} />}
          </div>} />
        {run && <SettingsRow label="Last reading" description={<span className="tabular-nums">
          {`${run.status.charAt(0).toUpperCase()}${run.status.slice(1)}`} {relative(run.updatedAt)}. Found {count(run.proposalCount, "new memory", "new memories")}{(run.knownCount ?? 0) > 0 && `, ${run.knownCount} already known`}. {run.observedTokens.toLocaleString()} tokens, ${(run.spendMicrousd / 1_000_000).toFixed(4)}.
        </span>} />}
      </SettingsGroup>
      <SettingsGroup label="Cleaning up">
        <SettingsRow label="Clean up every night" description="Merges repeats, retires what is stale and sorts memories into topics. You can undo every change under Activity."
          control={<Switch label="Clean up every night" checked={nightly !== undefined && nightly !== "off"} disabled={busy || nightly === undefined}
            onChange={next => void act(async () => patch({ nightly: (await bridgeApi.updateConsolidationSettings(next ? "propose" : "off")).mode }), "Couldn't change the nightly clean-up.")} />} />
        <SettingsRow label="Waiting memories go away" description={retention ? <span className="tabular-nums">When you don't answer. {retention.heldProposals} of {retention.maxProposals} places are taken.</span> : "When you don't answer."}
          control={<Select label="Waiting memories go away" width={WIDTH} value={String(retention?.proposalTtlDays ?? 7)} disabled={busy || !retention} options={EXPIRY}
            onChange={next => void saveRetention(Number(next), retention?.retireUnusedAfterDays ?? null)} />} />
        <SettingsRow label="Retire unused memories" description="Only ones Bridge saved itself. What you added never retires, and you can restore anything."
          control={<Select label="Retire unused memories" width={WIDTH} value={String(retention?.retireUnusedAfterDays ?? "never")} disabled={busy || !retention} options={RETIRE}
            onChange={next => void saveRetention(retention?.proposalTtlDays ?? 7, next === "never" ? null : Number(next))} />} />
      </SettingsGroup>
      {capabilities && capabilities.providerNative.length > 0 && <SettingsGroup label="Agents' own memory">
        {capabilities.providerNative.map(item => <SettingsRow key={`${item.harness}:${item.command}`} label={harnessLabel(item.harness)}
          description={<>{item.description} with <span className="font-mono">/{item.command}</span> in a chat. It stays with that agent.</>} />)}
      </SettingsGroup>}
    </div>
  </div>;
}
