import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeApi } from "./api";
import type { VoiceConfigResult } from "./protocol/generated/protocol";

const RETRY_BASE_MS = 1_000;
const MAX_RETRIES = 5;

/**
 * The saved voice settings, and a way to read them again after a change.
 *
 * Until they arrive the app dictates with the local engine, so one failed read
 * at launch (the daemon can still be starting) left a cloud user on local
 * until the next restart. A failed read is repeated, more slowly each time.
 */
export function useVoiceConfig(): readonly [VoiceConfigResult | undefined, () => void] {
  const [config, setConfig] = useState<VoiceConfigResult>();
  const run = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const refresh = useCallback(() => {
    const current = ++run.current;
    clearTimeout(timer.current);
    const read = async (attempt: number): Promise<void> => {
      try {
        const next = await bridgeApi.voiceConfigGet();
        if (run.current === current) setConfig(next);
      } catch (cause) {
        if (run.current !== current) return;
        console.warn("[bridge] voiceConfigGet failed", cause);
        if (attempt < MAX_RETRIES) timer.current = setTimeout(() => void read(attempt + 1), RETRY_BASE_MS * 2 ** attempt);
      }
    };
    void read(0);
  }, []);
  useEffect(() => {
    refresh();
    return () => { run.current += 1; clearTimeout(timer.current); };
  }, [refresh]);
  return [config, refresh];
}
