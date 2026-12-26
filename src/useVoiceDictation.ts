import { useEffect, useLayoutEffect, useState } from "react";
import { bridgeApi } from "./api";
import type { VoiceCapabilitiesResult, VoiceProviderId, VoiceRecoveryAction } from "./protocol/generated/protocol";
import { VoiceCapture } from "./voiceCapture";
import { VoiceDictationController, type VoiceDraft, type VoiceView } from "./voiceDictation";
import { useLatest } from "./useLatest";
import { useResetOnChange } from "./useResetOnChange";

// Composers that mount together share one local probe instead of racing two.
let inflightLocalProbe: Promise<VoiceCapabilitiesResult> | undefined;
function probeCapabilities(sessionId?: string): Promise<VoiceCapabilitiesResult> {
  if (sessionId !== undefined) return bridgeApi.voiceCapabilities(sessionId);
  inflightLocalProbe ??= bridgeApi.voiceCapabilities(undefined).finally(() => { inflightLocalProbe = undefined; });
  return inflightLocalProbe;
}

type Capability = { scope: string; available: boolean; reason: string; recovery?: VoiceRecoveryAction };

type Options = {
  ownerKey?: string;
  sessionId?: string;
  provider: VoiceProviderId;
  harness?: string;
  kind?: string;
  runtimeStatus?: string;
  working?: boolean;
  readDraft(): VoiceDraft;
  commit(text: string, caret: number): void;
};

/** React owns presentation; the controller owns all async recording resources. */
export function useVoiceDictation(options: Options) {
  const latest = useLatest(options);
  const [view, setView] = useState<VoiceView>({ state: "idle", preview: "" });
  const [capability, setCapability] = useState<Capability>({ scope: "", available: false, reason: "Checking dictation availability" });
  const [listening, setListening] = useState(false);
  const [subscriptionError, setSubscriptionError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  // Local and cloud speech never touch the chat, so only the experimental Codex
  // transport re-probes (and cancels) as the session or its turn changes.
  const bound = options.provider === "codex";
  const sessionScope = bound ? [options.sessionId, options.harness, options.kind, options.runtimeStatus, options.working] : [];
  const scope = JSON.stringify([options.provider, ...sessionScope, refresh]);
  const cancelScope = JSON.stringify([options.ownerKey, options.sessionId, options.provider, ...sessionScope]);
  const [controller] = useState(() => new VoiceDictationController({
    transport: {
      start: bridgeApi.voiceStart,
      append: bridgeApi.voiceAppend,
      stop: bridgeApi.voiceStop,
      cancel: bridgeApi.voiceCancel,
    },
    capture: (chunk, error) => VoiceCapture.start(chunk, error),
    readDraft: () => latest.current.readDraft(),
    commit: (text, caret) => latest.current.commit(text, caret),
    changed: setView,
  }));

  // A retry starts from a fresh connection, before it paints.
  useResetOnChange([controller, refresh], () => { setListening(false); setSubscriptionError(undefined); });
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    void bridgeApi.onVoiceTranscript(event => { if (active) controller.receive(event); }).then(unlisten => {
      if (active) { off = unlisten; setListening(true); } else unlisten();
    }).catch(() => {
      if (active) setSubscriptionError("Could not connect to dictation events. Retry.");
    });
    return () => { active = false; off?.(); controller.cancel(); };
  }, [controller, refresh]);

  useEffect(() => {
    // A window covered by another one counts as hidden. The microphone is
    // released, and what was said so far still reaches the draft.
    const onHidden = () => {
      if (document.visibilityState === "hidden") void controller.stop("Dictation finished because Bridge went out of view.");
    };
    const onPageHide = () => controller.cancel();
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [controller]);

  // A scope whose answer has not come back reads as "Checking"; one where the
  // chat's turn is still running needs no probe at all.
  const waitForTurn = bound && !!options.working;
  useEffect(() => {
    if (waitForTurn) return;
    let current = true;
    void probeCapabilities(bound ? options.sessionId : undefined).then(result => {
      if (!current) return;
      const provider = result.providers.find(item => item.provider === options.provider);
      setCapability({ scope, available: provider?.state === "ready",
        reason: provider?.unavailableReason ?? "No dictation provider is ready.",
        recovery: provider?.recoveryAction ?? undefined });
    }).catch(() => {
      if (current) setCapability({ scope, available: false, reason: "Could not check dictation availability. Retry.", recovery: "retry" });
    });
    return () => { current = false; };
    // `scope` serializes every input this probe reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  // Check every commit, including updates from shortcuts and restored drafts.
  useLayoutEffect(() => { controller.draftChanged(); });
  useLayoutEffect(() => () => { controller.cancel(); }, [controller, cancelScope]);

  const shown: Capability = waitForTurn ? { scope, available: false, reason: "Wait for the current turn to finish before dictating." } : capability;
  const currentCapability = shown.scope === scope;
  const available = !!options.ownerKey && currentCapability && shown.available && listening;

  // Pre-warm the selected local Metal model when a composer with local voice available
  // mounts so the first take skips the "model" loading phase.
  useEffect(() => {
    if (options.provider !== "local" || !available) return;
    void bridgeApi.voiceLocalPrewarm?.().catch(() => undefined);
  }, [options.provider, available]);

  return {
    ...view,
    meter: controller.meter,
    available,
    unavailableReason: subscriptionError ?? (!currentCapability ? "Checking dictation availability" : shown.available && !listening ? "Connecting to dictation events" : shown.reason),
    recovery: subscriptionError ? "retry" as const : currentCapability ? shown.recovery : undefined,
    active: view.state === "starting" || view.state === "recording" || view.state === "stopping",
    start: () => available ? controller.start(options.provider) : Promise.resolve(),
    stop: () => controller.stop(),
    cancel: () => controller.cancel(),
    prewarm: () => {
      if (options.provider === "local" && available) {
        void bridgeApi.voiceLocalPrewarm?.().catch(() => undefined);
      }
    },
    isActive: () => controller.active,
    retry: () => { controller.cancel(); setListening(false); setRefresh(value => value + 1); },
  };
}
