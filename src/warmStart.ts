import { useCallback, useEffect, useState } from "react";
import { bridgeApi } from "./api";
import { BUILT_IN_HARNESSES } from "./acpRegistry";

export function asksBeforeWarmStart(harness: string | null | undefined): harness is string {
  return !!harness && !BUILT_IN_HARNESSES.has(harness);
}

export function mayWarmStart(harness: string, choices: Record<string, boolean> | undefined): boolean {
  return harness === "claude" || (asksBeforeWarmStart(harness) && choices?.[harness] === true);
}

export const warmStartGain = (name: string) =>
  `Bridge opens ${name}'s session while you write your first message, so its reply starts about 2 seconds sooner.`;

export const warmStartCost = (name: string) =>
  `${name} saves every session it opens, so each new chat you start and never send leaves an empty conversation in ${name}'s own history.`;

export type WarmStart = {
  choices: Record<string, boolean> | undefined;
  choose: (harness: string, on: boolean) => Promise<void>;
};

export function useWarmStart(): WarmStart {
  const [choices, setChoices] = useState<Record<string, boolean>>();
  useEffect(() => {
    let live = true;
    const read = () => {
      void bridgeApi.getAppPreferences().then(prefs => { if (live) setChoices({ ...prefs.values.warmStart }); }, () => undefined);
    };
    read();
    let off: (() => void) | undefined;
    void bridgeApi.onAppPreferencesChanged(read).then(stop => { if (live) off = stop; else stop(); }, () => undefined);
    return () => { live = false; off?.(); };
  }, []);
  const choose = useCallback(async (harness: string, on: boolean) => {
    const saved = await bridgeApi.saveAppPreferences({ warmStart: { [harness]: on } });
    setChoices({ ...saved.values.warmStart });
  }, []);
  return { choices, choose };
}
