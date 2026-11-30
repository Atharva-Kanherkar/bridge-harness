import { WifiOff } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { watchDaemonConnection } from "../api";
import { getDaemonConnection, subscribeDaemonConnection } from "../daemonConnection";

export const RECONNECTING_COPY = "Reconnecting to Bridge's background service. A message you send now can fail until the connection is back.";
export const REFUSED_COPY = "Bridge's background service refused this tab's link, which can be wrong or expired. Run bun run web:link to make a new one and open it.";

/** Says so when the app cannot reach Bridge's background service. It is a state, not an
 * error: `role="status"`, and it clears by itself when the connection returns. Renders
 * nothing while connected, and always in mock mode, which has no service to lose. */
export function DaemonConnectionBanner({ className }: { className?: string }) {
  const connection = useSyncExternalStore(subscribeDaemonConnection, getDaemonConnection, getDaemonConnection);
  useEffect(() => watchDaemonConnection(), []);
  if (connection === "connected") return null;
  return <Alert variant="warning" role="status" className={className}>
    <WifiOff size={16} aria-hidden="true" />
    <AlertDescription>{connection === "refused" ? REFUSED_COPY : RECONNECTING_COPY}</AlertDescription>
  </Alert>;
}
