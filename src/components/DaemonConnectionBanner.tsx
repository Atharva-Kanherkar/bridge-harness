import { WifiOff } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { getDaemonConnection, getDaemonRecoveries, getDaemonRefusal, subscribeDaemonConnection } from "../daemonConnection";

export const RECONNECTING_COPY = "Reconnecting to Bridge's background service. A message you send now can fail until the connection is back.";
export const RECONNECTED_COPY = "Reconnected to Bridge's background service.";
export const UNAUTHORIZED_COPY = "This tab's link is no longer accepted. Make a new one with bun run web:link and open it.";
export const INCOMPATIBLE_COPY = "This tab is from a different version of Bridge than its background service. Reload the page. If that does not help, update Bridge.";
/** How long a screen reader's "reconnected" note stays in the region. */
const RECONNECTED_MS = 4_000;

/** Says so when the app cannot reach Bridge's background service. It is a state, not an
 * error. The `role="status"` region is always mounted, so a screen reader hears the banner
 * appear and clear; the empty region takes no space, which is why the spacing lives on the
 * Alert (`className`). Renders nothing visible while connected, and always in mock mode.
 * Starting the connection watcher is the app's job (`AppContent`), not this component's. */
export function DaemonConnectionBanner({ className, glass }: { className?: string; glass?: boolean }) {
  const connection = useSyncExternalStore(subscribeDaemonConnection, getDaemonConnection, getDaemonConnection);
  const refusal = useSyncExternalStore(subscribeDaemonConnection, getDaemonRefusal, getDaemonRefusal);
  // The "reconnected" note belongs to one recovery and is spent four seconds after it.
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
  // The description stacks its children, so the sentence has to be one child.
  return <p>{before}<code className="font-mono text-code-ink">bun run web:link</code>{after}</p>;
}
