import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeApi } from "./api";
import { friendlyError } from "./errors";
import type { ChatDefaults, ResolvedChatSettings } from "./protocol/generated/protocol";
import { useLatest } from "./useLatest";

type Resolution = {
  key: string;
  workspaceId: string | null;
  settings?: ResolvedChatSettings;
  error?: string;
};

const draftKey = (workspaceId: string | null, overrides: ChatDefaults) => JSON.stringify([workspaceId, overrides]);

/** Responses are bound to both scope and choices, including during retargeting.
 *
 *  The last resolution for the same project stays on screen while a new one is
 *  in flight. Clearing it on every choice made the whole draft blank mid-request
 *  (the model pill fell back to a guess and a worktree toggle flipped back),
 *  which is the flicker a fast local read was hiding rather than avoiding. A
 *  change of project still clears, because those defaults are not this
 *  project's. */
export function useResolvedChatDraft(workspaceId: string | null, overrides: ChatDefaults, enabled: boolean) {
  const [result, setResult] = useState<Resolution>();
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const key = draftKey(workspaceId, overrides);
  // The serialized key decides when to ask again; the request reads the
  // overrides that key was made from.
  const latestOverrides = useLatest(overrides);
  useEffect(() => {
    const request = ++generation.current;
    if (!enabled) return;
    void bridgeApi.resolveChatSettings({ workspaceId, overrides: latestOverrides.current }).then(settings => {
      if (generation.current === request) setResult({ key, workspaceId, settings });
    }).catch(error => {
      if (generation.current === request) setResult({ key, workspaceId, error: friendlyError(error, "Couldn't load this project's chat defaults.") });
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- a request generation counter, not a DOM ref: cleanup must bump its latest value
    return () => { generation.current++; };
    // The serialized key covers the complete typed request without object-identity churn.
  }, [key, enabled, refresh, workspaceId, latestOverrides]);
  // A resolution for another project is not a stale answer, it is a different
  // question: drop it rather than paint one project's defaults on another.
  const current = result?.workspaceId === workspaceId ? result : undefined;
  return {
    settings: current?.settings,
    error: current?.key === key ? current.error : undefined,
    loading: enabled && current?.key !== key,
    /** The answer held for exactly this project and these choices, so a send
     *  need not ask again. The create still refuses a revision that moved. */
    settingsFor: (forWorkspaceId: string | null, forOverrides: ChatDefaults) =>
      result?.key === draftKey(forWorkspaceId, forOverrides) ? result.settings : undefined,
    reload: useCallback(() => setRefresh(value => value + 1), []),
  };
}
