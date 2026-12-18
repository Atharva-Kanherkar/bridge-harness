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

export function useResolvedChatDraft(workspaceId: string | null, overrides: ChatDefaults, enabled: boolean) {
  const [result, setResult] = useState<Resolution>();
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const key = JSON.stringify([workspaceId, overrides]);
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
  }, [key, enabled, refresh, workspaceId, latestOverrides]);
  const current = result?.workspaceId === workspaceId ? result : undefined;
  return {
    settings: current?.settings,
    error: current?.key === key ? current.error : undefined,
    loading: enabled && current?.key !== key,
    reload: useCallback(() => setRefresh(value => value + 1), []),
  };
}
