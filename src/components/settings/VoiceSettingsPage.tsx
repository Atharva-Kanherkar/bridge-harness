import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Cloud, Cpu, Download, KeyRound, Mic, RotateCcw, Trash2, Zap } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type {
  VoiceCloudProviderId,
  VoiceConfigResult,
  VoiceLocalSetupState,
  VoiceLocalStatusResult,
  VoiceProviderId,
} from "../../protocol/generated/protocol";
import { VoiceMicrophoneTest } from "./VoiceMicrophoneTest";
import {
  Field,
  GhostButton,
  PrimaryButton,
  Segmented,
  Select,
  SettingsBlockRow,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  StatusPill,
  TextButton,
  type PillTone,
} from "./kit";
import { RowButton } from "@/components/ui/row";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useLatest } from "../../useLatest";

const ACTIVE = new Set<VoiceLocalSetupState>(["downloadingRuntime", "downloadingModel", "installing"]);
const STATE_LABEL: Record<VoiceLocalSetupState, string> = {
  notInstalled: "Not installed",
  downloadingRuntime: "Downloading engine",
  downloadingModel: "Downloading model",
  installing: "Installing",
  ready: "Ready",
  failed: "Needs attention",
  unsupported: "Unsupported",
};

const LANGUAGE_OPTIONS = [
  { value: "auto", label: "Auto-detect" },
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "it", label: "Italian" },
  { value: "pt", label: "Portuguese" },
  { value: "nl", label: "Dutch" },
  { value: "ja", label: "Japanese" },
  { value: "ko", label: "Korean" },
  { value: "zh", label: "Chinese" },
  { value: "hi", label: "Hindi" },
];

function tone(state: VoiceLocalSetupState): PillTone {
  if (state === "ready") return "success";
  if (state === "failed") return "destructive";
  if (state === "unsupported") return "warning";
  return ACTIVE.has(state) ? "info" : "neutral";
}

function bytes(value: number): string {
  const mib = value / (1024 * 1024);
  return `${mib >= 100 ? Math.round(mib) : mib.toFixed(1)} MiB`;
}

function languageBadge(languages: readonly string[]): string {
  if (languages.length > 2) return "Multilingual";
  if (languages.length === 2) return languages.map(l => l.toUpperCase()).join(" · ");
  return (languages[0] ?? "EN").toUpperCase();
}

export function VoiceSettingsPage({ onError, onChanged }: {
  onError: (message: string) => void;
  onChanged?: () => void;
}) {
  const [status, setStatus] = useState<VoiceLocalStatusResult>();
  const [config, setConfig] = useState<VoiceConfigResult>();
  const [loadError, setLoadError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [details, setDetails] = useState(false);
  const previousState = useRef<VoiceLocalSetupState>();
  const latest = useLatest({ onChanged, onError });
  const generation = useRef(0);
  const mounted = useRef(false);
  const mutation = useRef(false);

  const acceptStatus = useCallback((next: VoiceLocalStatusResult) => {
    setStatus(next);
    setLoadError(undefined);
    if (previousState.current !== next.state && (next.state === "ready" || (previousState.current && next.state === "notInstalled"))) {
      latest.current.onChanged?.();
    }
    previousState.current = next.state;
  }, [latest]);

  const refreshConfig = useCallback(async () => {
    try {
      const next = await bridgeApi.voiceConfigGet();
      if (mounted.current) setConfig(next);
    } catch {
      // Config is optional in older/mock environments.
    }
  }, []);

  const refresh = useCallback(async () => {
    if (mutation.current) return;
    const request = ++generation.current;
    try {
      const next = await bridgeApi.voiceLocalStatus();
      if (mounted.current && request === generation.current) acceptStatus(next);
      void refreshConfig();
    } catch {
      if (mounted.current && request === generation.current) setLoadError("Could not check local dictation. Try again.");
    }
  }, [acceptStatus, refreshConfig]);

  useEffect(() => {
    mounted.current = true;
    // oxlint-disable-next-line react/set-state-in-effect -- refresh sets state only from its answer, after an await
    void refresh();
    return () => { mounted.current = false; generation.current += 1; };
  }, [refresh]);

  const active = !!status && ACTIVE.has(status.state);
  useEffect(() => {
    if (!active || busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh();
      if (!disposed) timer = setTimeout(() => void poll(), 750);
    };
    timer = setTimeout(() => void poll(), 750);
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, busy, refresh]);

  const mutateLocal = async (operation: "setup" | "remove", modelId?: string) => {
    if (mutation.current || testing) return;
    if (operation === "remove" && !window.confirm(modelId
      ? `Remove local speech model "${modelId}" from this Mac?`
      : "Remove the local dictation engine and speech models from this Mac?")) {
      return;
    }
    mutation.current = true;
    const request = ++generation.current;
    setBusy(true);
    try {
      const next = await (operation === "setup"
        ? bridgeApi.voiceLocalSetup(modelId)
        : bridgeApi.voiceLocalRemove(modelId));
      if (mounted.current && request === generation.current) {
        acceptStatus(next);
        void refreshConfig();
      }
    } catch (error) {
      if (mounted.current) {
        latest.current.onError(friendlyError(error, operation === "setup" ? "Couldn't set up local dictation." : "Couldn't remove local dictation."));
      }
    } finally {
      mutation.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const updateConfig = async (patch: Parameters<typeof bridgeApi.voiceConfigUpdate>[0]) => {
    if (savingConfig || testing) return;
    setSavingConfig(true);
    try {
      const next = await bridgeApi.voiceConfigUpdate(patch);
      if (mounted.current) {
        setConfig(next);
        latest.current.onChanged?.();
        void refresh();
      }
    } catch (error) {
      if (mounted.current) latest.current.onError(friendlyError(error, "Couldn't update voice settings."));
    } finally {
      if (mounted.current) setSavingConfig(false);
    }
  };

  const saveCloudKey = async (provider: VoiceCloudProviderId, key?: string) => {
    if (savingKey) return;
    setSavingKey(true);
    try {
      const next = await bridgeApi.voiceCloudKeySet(provider, key);
      if (mounted.current) {
        setConfig(next);
        setApiKeyDraft("");
        latest.current.onChanged?.();
      }
    } catch (error) {
      if (mounted.current) latest.current.onError(friendlyError(error, "Couldn't update cloud API key."));
    } finally {
      if (mounted.current) setSavingKey(false);
    }
  };

  const progress = status && status.downloadBytes > 0
    ? Math.min(100, Math.round((status.downloadedBytes / status.downloadBytes) * 100)) : 0;

  const activeProvider: VoiceProviderId = config?.provider === "cloud" ? "cloud" : "local";
  const activeLocalModel = config?.localModels.find(m => m.id === config.localModelId);
  const selectedCloudProvider = config?.cloudProviders.find(p => p.id === config.cloudProvider);
  const cloudReady = activeProvider === "cloud" && !!selectedCloudProvider?.hasApiKey;
  const secondaryModelFailed = status?.state === "failed" && !!activeLocalModel && status.modelId !== activeLocalModel.id;
  const activeLocalState: VoiceLocalSetupState | undefined = secondaryModelFailed && activeLocalModel.installed ? "ready" : status?.state;
  const showTopReason = !!status?.reason && (!secondaryModelFailed || !config?.localModels.length);
  const installedCount = config?.localModels.filter(m => m.installed).length ?? 0;
  const savedCloudCount = config?.cloudProviders.filter(p => p.hasApiKey).length ?? 0;

  const localSection = <>
    <SettingsGroup
      anchor="local-dictation"
      label="Local dictation"
      note={activeProvider === "local" ? "Active · Apple Silicon Metal" : "Apple Silicon Metal · private on-device"}
    >
      {showTopReason && status?.reason && (
        <SettingsRow
          lead={<CircleAlert size={15} strokeWidth={1.6} aria-hidden="true" className={status.state === "failed" ? "text-destructive" : undefined} />}
          label={status.state === "failed" ? "Setup failed" : "Dictation is not available here"}
          description={
            <span role={status.state === "failed" ? "alert" : undefined} className={status.state === "failed" ? "text-destructive" : undefined}>
              {status.state === "failed" ? friendlyError(status.reason, "Couldn't set up local dictation. Try again.") : status.reason}
            </span>
          }
        />
      )}
      <SettingsRow
        label={activeLocalModel ? activeLocalModel.name : "English speech model"}
        description={activeLocalModel
          ? `${activeLocalModel.streaming ? "Real-time streaming" : "Fast on-device"} · audio stays on this Mac`
          : "English (en-US) · audio stays on this Mac"}
        lead={<Cpu size={14} strokeWidth={1.7} aria-hidden="true" />}
        adornment={activeLocalModel?.streaming ? <StatusPill tone="info">Streaming</StatusPill> : undefined}
        control={activeLocalState
          ? <StatusPill tone={tone(activeLocalState)}>{STATE_LABEL[activeLocalState]}</StatusPill>
          : loadError
            ? <StatusPill>Unavailable</StatusPill>
            : <SkeletonRegion label="Checking voice"><Skeleton className="h-5 w-16 rounded-full" /></SkeletonRegion>}
      />
      {loadError && <SettingsBlockRow>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="text-meta text-destructive">{loadError}</p>
          <GhostButton disabled={busy} onClick={() => void refresh()}><RotateCcw size={12} aria-hidden="true" />Retry status</GhostButton>
        </div>
      </SettingsBlockRow>}
      {status && activeLocalState && activeLocalState !== "ready" && activeLocalState !== "unsupported" && (
        <SettingsBlockRow>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-meta text-muted-foreground">{bytes(status.downloadBytes)} download · about {bytes(status.installedBytes)} installed</p>
            <GhostButton busy={busy} disabled={busy || active} onClick={() => void mutateLocal("setup", activeLocalModel?.id)}>
              {activeLocalState === "failed" ? <RotateCcw size={12} aria-hidden="true" /> : <Download size={12} aria-hidden="true" />}
              {active ? STATE_LABEL[status.state] : activeLocalState === "failed" ? "Retry download" : "Download and install"}
            </GhostButton>
          </div>
          <p className="mt-2 text-meta leading-relaxed text-muted-foreground">
            {activeLocalModel?.license ?? "NVIDIA Open Model License"}.{" "}
            <a
              href={activeLocalModel?.licenseUrl ?? "https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/"}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              Review model terms
            </a>{" "}
            before installing.
          </p>
        </SettingsBlockRow>
      )}
      {active && (
        <SettingsBlockRow
          label={STATE_LABEL[status.state]}
          description={`${progress}% · ${bytes(status.downloadedBytes)} of ${bytes(status.downloadBytes)}`}
        >
          <progress
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-foreground [&::-moz-progress-bar]:bg-foreground"
            aria-label="Local dictation setup"
            value={progress}
            max={100}
          />
        </SettingsBlockRow>
      )}
      {activeProvider === "local" && activeLocalState === "ready" && (
        <VoiceMicrophoneTest provider="local" onActiveChange={setTesting} />
      )}
      {status && <SettingsRow label="Model details" description="Engine, storage and license" onOpen={() => setDetails(value => !value)} expanded={details} />}
      {details && status && <SettingsBlockRow>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-meta">
          <dt className="text-muted-foreground">Model</dt><dd className="text-foreground">{activeLocalModel?.name ?? "NVIDIA Nemotron Speech Streaming"}</dd>
          <dt className="text-muted-foreground">Engine</dt><dd className="font-mono text-foreground">{status.engineVersion.startsWith("1.") ? `sherpa-onnx ${status.engineVersion}` : status.engineVersion}</dd>
          <dt className="text-muted-foreground">Storage</dt><dd className="text-foreground">About {bytes(status.installedBytes)}</dd>
          <dt className="text-muted-foreground">License</dt><dd className="text-foreground">{activeLocalModel?.license ?? "NVIDIA Open Model License"}</dd>
        </dl>
      </SettingsBlockRow>}
      {activeLocalState === "ready" && <SettingsBlockRow>
        <TextButton busy={busy} tone="destructive" disabled={busy || testing} onClick={() => void mutateLocal("remove")}>
          <Trash2 size={12} aria-hidden="true" />Remove local model
        </TextButton>
      </SettingsBlockRow>}
    </SettingsGroup>

    {config && config.localModels.length > 0 && (
      <SettingsGroup
        anchor="local-models"
        label="Local model catalog"
        note={`${installedCount} of ${config.localModels.length} installed · pre-warmed for instant start`}
      >
        {config.localModels.map(model => {
          const isDownloading = active && status?.modelId === model.id;
          const rowFailed = status?.state === "failed" && status.modelId === model.id && !!status.reason;
          return <SettingsRow
            key={model.id}
            label={model.name}
            description={rowFailed
              ? <span role="alert" className="text-destructive">{friendlyError(status.reason, "Install failed. Try again.")}</span>
              : isDownloading && status
                ? `${STATE_LABEL[status.state]} · ${progress}% (${bytes(status.downloadedBytes)} / ${bytes(status.downloadBytes)})`
                : `${model.description} · ${bytes(model.downloadBytes)}`}
            adornment={
              <span className="inline-flex items-center gap-1">
                {model.streaming
                  ? <StatusPill tone="info"><Zap size={10} aria-hidden="true" />Streaming</StatusPill>
                  : <StatusPill tone="neutral">Fast</StatusPill>}
                <StatusPill tone="neutral">{languageBadge(model.languages)}</StatusPill>
              </span>
            }
            control={
              <div className="flex items-center gap-1.5">
                {model.installed ? (
                  <>
                    {model.active ? (
                      <StatusPill tone="success"><Check size={11} aria-hidden="true" />Active</StatusPill>
                    ) : (
                      <GhostButton disabled={savingConfig || busy || testing} onClick={() => void updateConfig({ provider: "local", localModelId: model.id })}>
                        Use
                      </GhostButton>
                    )}
                    <TextButton tone="destructive" disabled={busy || active || testing} ariaLabel={`Remove ${model.name}`} onClick={() => void mutateLocal("remove", model.id)}>
                      <Trash2 size={12} aria-hidden="true" />
                    </TextButton>
                  </>
                ) : (
                  <GhostButton
                    busy={isDownloading}
                    disabled={busy || active || testing}
                    onClick={() => void mutateLocal("setup", model.id)}
                  >
                    {rowFailed ? <RotateCcw size={12} aria-hidden="true" /> : <Download size={12} aria-hidden="true" />}
                    {isDownloading ? "Downloading" : rowFailed ? "Retry" : "Install"}
                  </GhostButton>
                )}
              </div>
            }
          />;
        })}
      </SettingsGroup>
    )}
  </>;

  const cloudSection = config && config.cloudProviders.length > 0 ? (
    <SettingsGroup
      anchor="cloud-dictation"
      label="Cloud transcription"
      note={`${savedCloudCount} key${savedCloudCount === 1 ? "" : "s"} saved in Keychain`}
    >
      <SettingsBlockRow
        label="Cloud provider"
        description={selectedCloudProvider?.description ?? "Bring your own API key for cloud STT"}
        action={
          <Select
            label="Cloud STT provider"
            value={config.cloudProvider}
            disabled={savingConfig || testing}
            onChange={cloudProvider => {
              setApiKeyDraft("");
              void updateConfig({ cloudProvider: cloudProvider as VoiceCloudProviderId });
            }}
            options={config.cloudProviders.map(p => ({
              value: p.id,
              label: `${p.name}${p.streaming ? " · Streaming" : ""}`,
            }))}
          />
        }
      >
        <div role="radiogroup" aria-label="Cloud transcription providers" className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {config.cloudProviders.map(provider => {
            const chosen = provider.id === config.cloudProvider;
            return (
              <RowButton
                key={provider.id}
                tone="choice"
                size="sm"
                shape="rounded"
                role="radio"
                aria-checked={chosen}
                active={chosen}
                disabled={savingConfig || testing}
                onClick={() => {
                  if (chosen) return;
                  setApiKeyDraft("");
                  void updateConfig({ cloudProvider: provider.id });
                }}
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <Cloud size={13} strokeWidth={1.7} aria-hidden="true" className="shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium text-foreground">{provider.name}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {provider.streaming && <StatusPill tone="info">Live</StatusPill>}
                  {provider.hasApiKey && <StatusPill tone="success"><KeyRound size={10} aria-hidden="true" />Key</StatusPill>}
                </span>
              </RowButton>
            );
          })}
        </div>
      </SettingsBlockRow>
      {selectedCloudProvider && (
        <SettingsRow
          label="Cloud model"
          description={selectedCloudProvider.models.find(m => m.id === config.cloudModelId)?.description}
          control={
            <Select
              label="Cloud STT model"
              value={config.cloudModelId}
              disabled={savingConfig || testing}
              onChange={cloudModelId => void updateConfig({ cloudModelId })}
              options={selectedCloudProvider.models.map(m => ({ value: m.id, label: m.name }))}
            />
          }
        />
      )}
      {selectedCloudProvider && (
        <SettingsBlockRow
          label={`${selectedCloudProvider.name} API key`}
          description={selectedCloudProvider.hasApiKey
            ? "Saved securely in Keychain. Enter a new key to replace it or remove it."
            : `Paste your ${selectedCloudProvider.name} API key to enable cloud dictation.`}
          action={selectedCloudProvider.hasApiKey ? <StatusPill tone="success"><KeyRound size={11} aria-hidden="true" />Saved</StatusPill> : undefined}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Field
              label={`${selectedCloudProvider.name} API key`}
              type="password"
              mono
              value={apiKeyDraft}
              onChange={setApiKeyDraft}
              placeholder={selectedCloudProvider.hasApiKey ? "••••••••••••••••" : "Paste API key…"}
              disabled={savingKey}
              width="min-w-0 flex-1"
              onKeyDown={event => {
                if (event.key === "Enter" && apiKeyDraft.trim()) {
                  void saveCloudKey(selectedCloudProvider.id, apiKeyDraft.trim());
                }
              }}
            />
            <PrimaryButton
              busy={savingKey}
              disabled={savingKey || !apiKeyDraft.trim()}
              onClick={() => void saveCloudKey(selectedCloudProvider.id, apiKeyDraft.trim())}
            >
              Save key
            </PrimaryButton>
            {selectedCloudProvider.hasApiKey && (
              <TextButton
                tone="destructive"
                disabled={savingKey}
                onClick={() => void saveCloudKey(selectedCloudProvider.id, undefined)}
              >
                Clear
              </TextButton>
            )}
          </div>
        </SettingsBlockRow>
      )}
      {cloudReady && (
        <VoiceMicrophoneTest
          provider="cloud"
          providerName={selectedCloudProvider?.name}
          onActiveChange={setTesting}
        />
      )}
    </SettingsGroup>
  ) : null;

  return <SettingsPage title="Voice" description="Dictate, review, then send. Fast on-device Apple Silicon Metal models or real-time cloud providers.">
    {config && (
      <SettingsGroup anchor="voice-mode" label="Dictation engine">
        <SettingsRow
          lead={<Mic size={14} strokeWidth={1.7} aria-hidden="true" />}
          label="Provider"
          description={activeProvider === "local"
            ? `${activeLocalModel?.name ?? "Local Metal"} · audio stays on this Mac`
            : `${selectedCloudProvider?.name ?? "Cloud"} · ${selectedCloudProvider?.hasApiKey ? "ready" : "API key required"}`}
          control={
            <Segmented
              label="Dictation provider"
              value={activeProvider}
              disabled={savingConfig || testing}
              onChange={value => void updateConfig({ provider: value as VoiceProviderId })}
              options={[
                { value: "local", label: "Local (Metal)" },
                { value: "cloud", label: "Cloud API" },
              ]}
            />
          }
        />
        <SettingsRow
          label="Language"
          description="Hint for multilingual models"
          control={
            <Select
              label="Dictation language"
              value={config.language}
              disabled={savingConfig || testing}
              onChange={language => void updateConfig({ language })}
              options={LANGUAGE_OPTIONS}
            />
          }
        />
      </SettingsGroup>
    )}

    {activeProvider === "cloud" ? (
      <>
        {cloudSection}
        {localSection}
      </>
    ) : (
      <>
        {localSection}
        {cloudSection}
      </>
    )}
  </SettingsPage>;
}
