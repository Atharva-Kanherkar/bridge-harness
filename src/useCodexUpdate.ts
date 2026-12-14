import { useEffect, useState } from "react";
import { bridgeApi } from "./api";
import { isOlderCodexVersion, latestCodexVersion, withCodexRefreshDeadline } from "./codexUpdate";
import type { CodexUpdatePhase } from "./components/CodexUpdateDialog";
import { errorMessage } from "./errors";

export type CodexUpdate = {
  /** The newest stable Codex release, once the release feed has answered. */
  latest: string | undefined;
  /** An older Codex is installed and the person has not dismissed the notice. */
  notice: boolean;
  /** The confirm dialog is open. */
  prompt: boolean;
  phase: CodexUpdatePhase;
  /** The last update finished and Bridge now runs a different Codex. */
  success: boolean;
  /** Opens the confirm dialog; clears the app error and any banner. */
  start: () => void;
  /** Installs the update, then refreshes the runtime. Ignored while one runs. */
  confirm: () => Promise<void>;
  setPrompt: (open: boolean) => void;
  dismissNotice: () => void;
  dismissSuccess: () => void;
};

type Options = {
  /** The Codex version Bridge runs now, from health. */
  installed: string | undefined;
  /** Shows or clears the app-wide error banner. */
  setError: (message: string | undefined) => void;
  /** Health is stale after a refresh; the caller refetches it. */
  invalidateHealth: () => void;
};

/**
 * The Codex update flow: compare the installed Codex with the latest stable
 * release, offer the update, install it and refresh the runtime.
 */
export function useCodexUpdate({ installed, setError, invalidateHealth }: Options): CodexUpdate {
  const [latest, setLatest] = useState<string>();
  const [notice, setNotice] = useState(false);
  const [prompt, setPrompt] = useState(false);
  const [phase, setPhase] = useState<CodexUpdatePhase>(null);
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    if (!installed || !/\d+\.\d+\.\d+/.test(installed)) return;
    const controller = new AbortController();
    void latestCodexVersion(controller.signal).then(release => {
      if (controller.signal.aborted) return;
      setLatest(release);
      setNotice(Boolean(release && isOlderCodexVersion(installed, release)));
    });
    return () => controller.abort();
  }, [installed]);

  const start = () => {
    setError(undefined);
    setNotice(false);
    setSuccess(false);
    setPrompt(true);
  };

  const confirm = async () => {
    if (phase) return;
    setPhase("installing");
    try {
      await bridgeApi.installCodexUpdate();
    } catch (cause) {
      const message = errorMessage(cause);
      setError(message.startsWith("Codex update") ? message : `Codex update failed: ${message}`);
      setPrompt(false);
      setPhase(null);
      return;
    }
    try {
      setPhase("refreshing");
      const refreshed = await withCodexRefreshDeadline(bridgeApi.refreshModelCatalogs());
      invalidateHealth();
      const refreshedVersion = refreshed.adapters.find(adapter => adapter.id === "codex")?.version;
      if (installed && refreshedVersion === installed) {
        setError(`The Codex installer finished, but Bridge still uses ${installed}. Restart Bridge or check the Codex runtime in Agent Fleet.`);
      } else {
        setSuccess(true);
      }
    } catch (cause) {
      console.warn("[codex-update] runtime refresh failed", cause);
      setError("The Codex installer finished, but Bridge could not refresh its runtime. Restart Bridge to check the new version.");
    } finally {
      setPrompt(false);
      setPhase(null);
    }
  };

  return {
    latest,
    notice,
    prompt,
    phase,
    success,
    start,
    confirm,
    setPrompt,
    dismissNotice: () => setNotice(false),
    dismissSuccess: () => setSuccess(false),
  };
}
