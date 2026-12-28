import { useCallback, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { bridgeApi } from "./api";
import { queryKeys } from "./queryClient";
import type { ModelSetupState } from "./types";

export function useBridgeServerState() {
  const queryClient = useQueryClient();
  const health = useQuery({ queryKey: queryKeys.health, queryFn: () => bridgeApi.health() });
  const modelSetup = useQuery({ queryKey: queryKeys.modelSetup, queryFn: () => bridgeApi.modelSetup() });
  // Health and model setup are read once (`retry: false`). If that was before a
  // browser tab's daemon answered, attaching is the cue to read them again.
  useEffect(() => bridgeApi.onBackendAttached(() => {
    void queryClient.refetchQueries({ predicate: query => query.state.status === "error" });
  }), [queryClient]);
  const acceptModelSetup = useCallback((setup: ModelSetupState) => {
    queryClient.setQueryData(queryKeys.modelSetup, setup);
  }, [queryClient]);
  const invalidateHealth = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.health });
  }, [queryClient]);

  return {
    health: health.data,
    healthError: health.error,
    modelSetup: modelSetup.data,
    modelSetupError: modelSetup.error,
    acceptModelSetup,
    invalidateHealth,
  };
}
