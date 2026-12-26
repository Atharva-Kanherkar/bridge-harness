import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cloudProjects, type HomeView } from "../../cloudProjects";
import { friendlyError } from "../../errors";

/** Under a new cloud chat: whether Bridge Cloud can take it, and the way to its settings. */
export function CloudDraftNote({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [home, setHome] = useState<HomeView | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    cloudProjects.home().then(
      found => { if (live) setHome(found); },
      cause => { if (live) setError(friendlyError(cause, "Couldn't reach Bridge Cloud.")); },
    );
    return () => { live = false; };
  }, []);
  const missing = home !== null && home.github === null;
  return <p role="status" className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">
    <span className={error ? "text-destructive" : undefined}>{error ?? (missing ? "Connect GitHub once before the first cloud chat." : "The agent works on a computer Bridge runs and asks here when it needs you.")}</span>
    {!error && <Button variant="link" size="inline" onClick={onOpenSettings}>{missing ? "Set up Cloud" : "Cloud settings"}</Button>}
  </p>;
}
