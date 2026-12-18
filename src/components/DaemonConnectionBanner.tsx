import { WifiOff } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { getDaemonConnection, getDaemonRecoveries, getDaemonRefusal, subscribeDaemonConnection } from "../daemonConnection";

export const RECONNECTING_COPY = "Reconnecting to Bridge's background service. A message you send now can fail until the connection is back.";
export const RECONNECTED_COPY = "Reconnected to Bridge's background service.";
export const UNAUTHORIZED_COPY = "This tab's link is no longer accepted. Make a new one with bun run web:link and open it.";
export const INCOMPATIBLE_COPY = "This tab is from a different version of Bridge than its background service. Reload the page. If that does not help, update Bridge.";
const RECONNECTED_MS = 4_000;

export function DaemonConnectionBanner({ className, glass }: { className?: string; glass?: boolean }) {
  const connection = useSyncExternalStore(subscribeDaemonConnection, getDaemonConnection, getDaemonConnection);
  const refusal = useSyncExternalStore(subscribeDaemonConnection, getDaemonRefusal, getDaemonRefusal);
  const recoveries = useSyncExternalStore(subscribeDaemonConnection, getDaemonRecoveries, getDaemonRecoveries);
  const [spent, setSpent] = useState(0);
  const reconnected = connection === "connected" && recoveries > spent;
  useEffect(() => {
    if (!reconnected) return;
    const timer = window.setTimeout(() => setSpent(recoveries), RECONNECTED_MS);
    return () => window.clearTimeout(timer);
  }, [reconnected, recoveries]);

  return <div role="status">
    {connection !== "connected" && <Alert variant="warning" glass={glass} size={glass ? "sm" : undefined} role={undefined} className={className}>
      <WifiOff size={16} aria-hidden="true" />
      <AlertDescription>
        {connection === "reconnecting" ? RECONNECTING_COPY : refusal === "incompatible_protocol" ? INCOMPATIBLE_COPY : <UnauthorizedCopy />}
      </AlertDescription>
    </Alert>}
    {connection === "connected" && reconnected && <span className="sr-only">{RECONNECTED_COPY}</span>}
  </div>;
}

function UnauthorizedCopy() {
  const [before, after] = UNAUTHORIZED_COPY.split("bun run web:link");
  return <p>{before}<code className="font-mono text-code-ink">bun run web:link</code>{after}</p>;
}
