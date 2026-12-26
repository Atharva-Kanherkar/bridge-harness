// Starting an agent while a new chat's first message is typed. Claude, Codex
// and OpenCode are warmed with no choice; an ACP agent only once the person
// says so, because it saves every session it opens and an unsent draft leaves
// one behind.

import { useCallback, useEffect, useState } from "react";
import { bridgeApi } from "./api";
import { BUILT_IN_HARNESSES } from "./acpRegistry";

/** Started early with no choice: an unsent draft leaves nothing in their own history. */
const ALWAYS_WARM: ReadonlySet<string> = new Set(["claude", "codex", "opencode"]);

/** A registry ACP agent: started early only when the person chose it. */
export function asksBeforeWarmStart(harness: string | null | undefined): harness is string {
  return !!harness && !BUILT_IN_HARNESSES.has(harness);
}

/** Whether a draft on `harness` may be started early, given the choices. */
export function mayWarmStart(harness: string, choices: Record<string, boolean> | undefined): boolean {
  return ALWAYS_WARM.has(harness) || (asksBeforeWarmStart(harness) && choices?.[harness] === true);
}

export const warmStartGain = (name: string) =>
  `Bridge opens ${name}'s session while you write your first message, so its reply starts about 2 seconds sooner.`;

export const warmStartCost = (name: string) =>
  `${name} saves every session it opens, so each new chat you start and never send leaves an empty conversation in ${name}'s own history.`;

export type WarmStart = {
  /** By agent id. Undefined until read, so nothing asks before the answer is known. */
  choices: Record<string, boolean> | undefined;
  choose: (harness: string, on: boolean) => Promise<void>;
};

/** The person's warm-start choices, kept current with the core. */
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
