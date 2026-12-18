import { useEffect, useLayoutEffect, useState } from "react";
import { bridgeApi } from "./api";
import type { VoiceCapabilitiesResult, VoiceProviderId, VoiceRecoveryAction } from "./protocol/generated/protocol";
import { VoiceCapture } from "./voiceCapture";
import { VoiceDictationController, type VoiceDraft, type VoiceView } from "./voiceDictation";
import { useLatest } from "./useLatest";
import { useResetOnChange } from "./useResetOnChange";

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

export function useVoiceDictation(options: Options) {
  const latest = useLatest(options);
  const [view, setView] = useState<VoiceView>({ state: "idle", preview: "" });
  const [capability, setCapability] = useState<Capability>({ scope: "", available: false, reason: "Checking dictation availability" });
  const [listening, setListening] = useState(false);
  const [subscriptionError, setSubscriptionError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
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
    const onHidden = () => { if (document.visibilityState === "hidden") controller.cancel(); };
    const onPageHide = () => controller.cancel();
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [controller]);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  useLayoutEffect(() => { controller.draftChanged(); });
  useLayoutEffect(() => () => { controller.cancel(); }, [controller, cancelScope]);

  const shown: Capability = waitForTurn ? { scope, available: false, reason: "Wait for the current turn to finish before dictating." } : capability;
  const currentCapability = shown.scope === scope;
  const available = !!options.ownerKey && currentCapability && shown.available && listening;

  useEffect(() => {
    if (options.provider !== "local" || !available) return;
    void bridgeApi.voiceLocalPrewarm?.().catch(() => undefined);
  }, [options.provider, available]);

  return {
    ...view,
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
