// Asks once, when a chat on Cursor or Antigravity opens, whether to show that
// agent's limits. Both are off by default (Cursor's are read with its desktop
// sign-in, Antigravity's through Google's own CLI under its terms), so without
// this a person only learned of the switch by finding Settings, Menu Bar.
import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeApi } from "../api";
import type { UsageProvider } from "../usage";
import { harnessLabel } from "../utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogPopup } from "@/components/ui/dialog";
import { LIMITS_SOURCE, limitsOff, useLimitSwitches } from "./UsageDot";

/** The chat agents whose limits are opt-in and worth asking about. OpenCode
 *  is left out: turning it on alone shows nothing until a Go key is saved. */
const ASKED: Record<string, UsageProvider> = {
  cursor: "cursor",
  antigravity: "antigravity",
  "antigravity-acp": "antigravity",
};

const storageKey = (provider: UsageProvider) => `bridge.limitsPrompt.${provider}`;

function answered(provider: UsageProvider): boolean {
  try { return localStorage.getItem(storageKey(provider)) != null; } catch { return true; }
}

function remember(provider: UsageProvider, answer: "on" | "later") {
  try { localStorage.setItem(storageKey(provider), answer); } catch { /* storage unavailable: ask again next time */ }
}

/** The prompt for the open chat's agent. Silent for every other agent, once
 *  answered, and while the settings are unknown. */
export function LimitsPrompt({ harness }: { harness: string | null | undefined }) {
  const provider = harness ? ASKED[harness] : undefined;
  const refresh = useCallback(() => { void bridgeApi.refreshProviderUsageOverviews().catch(() => undefined); }, []);
  const { settings, turningOn, turnOn, error } = useLimitSwitches(refresh);
  const [open, setOpen] = useState(false);
  const shown = useRef(new Set<UsageProvider>());
  const turnOnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!provider || shown.current.has(provider) || !limitsOff(settings, provider) || answered(provider)) return;
    shown.current.add(provider);
    // oxlint-disable-next-line react/set-state-in-effect -- opens once the switch is known to be off
    setOpen(true);
  }, [provider, settings]);

  // Closes itself once the switch is saved on.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the saved switch closes the prompt
    if (open && provider && settings && !limitsOff(settings, provider)) setOpen(false);
  }, [open, provider, settings]);

  if (!provider) return null;
  const label = harnessLabel(provider);
  const later = () => { remember(provider, "later"); setOpen(false); };
  return <Dialog open={open} onOpenChange={next => { if (!next && turningOn == null) later(); }}>
    <DialogPopup showCloseButton={false} initialFocus={turnOnRef} aria-label={`Show ${label} limits`} className="max-w-sm">
      <div className="flex flex-col gap-2 p-4">
        <h2 className="text-ui font-medium text-foreground">See your {label} limits in Bridge?</h2>
        <p className="text-caption leading-relaxed text-muted-foreground">
          Your {label} limits are off, so the usage card and menu bar show nothing for {label}. {LIMITS_SOURCE[provider]} You can change this later in Settings, Menu Bar.
        </p>
        {error && <p role="alert" className="text-caption leading-relaxed text-destructive">{error}</p>}
        <div className="mt-2 flex justify-end gap-2">
          <Button variant="ghost" onClick={later} disabled={turningOn != null}>Not now</Button>
          <Button ref={turnOnRef} loading={turningOn === provider} onClick={() => { remember(provider, "on"); turnOn(provider); }}>Turn on</Button>
        </div>
      </div>
    </DialogPopup>
  </Dialog>;
}
