import { useEffect, useState } from "react";
import { RefreshCw, ShieldCheck } from "lucide-react";
import { useLatest } from "../useLatest";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { DetectedImportSource } from "../protocol/generated/protocol";
import { MoveToBridge } from "./MoveToBridge";
import { SettingsPage } from "./settings/kit";
import { Button } from "./ui/button";

export function ImportHarnessSection({ onError }: { onError: (message: string) => void }) {
  const [sources, setSources] = useState<DetectedImportSource[] | null>(null);
  const [scanning, setScanning] = useState(true);

  const reportError = useLatest(onError);
  useEffect(() => {
    if (!scanning) return;
    let cancelled = false;
    bridgeApi.detectImportSources()
      .then(found => { if (!cancelled) setSources(found.sources); })
      .catch(error => {
        if (cancelled) return;
        setSources(current => current ?? []);
        reportError.current(friendlyError(error, "Couldn't look for other tools on this Mac."));
      })
      .finally(() => { if (!cancelled) setScanning(false); });
    return () => { cancelled = true; };
  }, [scanning, reportError]);

  return <SettingsPage
    title="Import"
    description="Bring your chats, workspaces, and setup into Bridge."
    action={<Button variant="outline" loading={scanning} onClick={() => setScanning(true)}><RefreshCw />Scan again</Button>}
  >
    <MoveToBridge sources={sources} onError={onError} />
    <p className="flex items-start gap-2.5 border-t border-foreground/8 pt-4 text-meta leading-relaxed text-foreground/65">
      <ShieldCheck size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      Everything stays on this Mac. Bridge removes secrets before saving and keeps imported setup off.
    </p>
  </SettingsPage>;
}
