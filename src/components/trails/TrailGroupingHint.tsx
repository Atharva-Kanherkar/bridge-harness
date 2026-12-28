import { Button } from "@/components/ui/button";

export const TRAIL_HINT_KEY = "bridge.sidebar.trailHint";
/** Fewer than this is not worth interrupting for. */
export const TRAIL_HINT_MIN = 2;

/** Whether the one offer was already made. */
export function trailHintSeen(): boolean {
  return localStorage.getItem(TRAIL_HINT_KEY) === "1";
}

export function rememberTrailHint(): void {
  localStorage.setItem(TRAIL_HINT_KEY, "1");
}

/** Offered once, with what grouping by trail would make of the chats there are. */
export function TrailGroupingHint({ chats, trails, onAccept, onDismiss }: { chats: number; trails: number; onAccept: () => void; onDismiss: () => void }) {
  return (
    <section aria-label="Group by trail" data-trail-hint="" className="mb-2 rounded-lg border border-border bg-card px-3 py-2.5">
      <p className="text-meta leading-snug text-foreground">{chats} of your chats look like {trails} pieces of work.</p>
      <p className="mt-0.5 text-caption leading-snug text-muted-foreground">Group them by trail? You can switch back any time.</p>
      <div className="mt-2 flex items-center gap-2">
        <Button size="compact" variant="secondary" onClick={onAccept}>Group them</Button>
        <Button size="compact" variant="ghost" onClick={onDismiss}>No thanks</Button>
      </div>
    </section>
  );
}
