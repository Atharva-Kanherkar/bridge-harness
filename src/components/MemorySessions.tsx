// Memory → Sessions: the stretches of work Bridge Everywhere saw, named, by
// day. Search reads names, summaries and apps; deleting a session deletes
// what Everywhere kept from it.

import { useCallback, useEffect, useState } from "react";
import { Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { bridgeApi } from "../api";
import { formatMinutes, groupSessionsByDay, sessionSpan } from "../everywhere";
import { friendlyError } from "../errors";
import type { EverywhereWorkSession } from "../protocol/generated/protocol";

/** How long typing settles before the search runs. */
const SEARCH_DELAY_MS = 200;

export function MemorySessions({ onError }: { onError: (message: string) => void }) {
  const [query, setQuery] = useState("");
  // The clock is read when a list arrives, not while rendering, so "Today"
  // means the day the list was fetched.
  const [loaded, setLoaded] = useState<{ sessions: EverywhereWorkSession[]; at: number }>();
  const [removing, setRemoving] = useState<string>();

  const load = useCallback((text: string) => bridgeApi.listEverywhereSessions(text, 200)
    .then(result => setLoaded({ sessions: result.sessions, at: Date.now() }))
    .catch(error => onError(friendlyError(error, "Couldn't load your work sessions."))), [onError]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(query), query ? SEARCH_DELAY_MS : 0);
    return () => window.clearTimeout(timer);
  }, [load, query]);

  const remove = async (session: EverywhereWorkSession) => {
    setRemoving(session.id);
    try {
      await bridgeApi.deleteEverywhereHistory({ kind: "session", id: session.id });
      setLoaded(current => current && { ...current, sessions: current.sessions.filter(candidate => candidate.id !== session.id) });
    } catch (error) {
      onError(friendlyError(error, "Couldn't delete that session."));
    } finally {
      setRemoving(undefined);
    }
  };

  const days = loaded ? groupSessionsByDay(loaded.sessions, new Date(loaded.at)) : [];

  return <div className="space-y-4">
    <InputGroup>
      <InputGroupAddon><Search size={14} aria-hidden="true" /></InputGroupAddon>
      <InputGroupInput
        aria-label="Search work sessions"
        placeholder="Search sessions"
        value={query}
        onChange={event => setQuery(event.currentTarget.value)}
      />
    </InputGroup>
    {loaded === undefined
      ? <SkeletonRows label="Loading work sessions" rows={4} />
      : days.length === 0
        ? <p className="py-8 text-center text-caption text-faint">
            {query.trim()
              ? "No session matches that."
              : "No work sessions yet. With Everywhere on, the apps and windows you work in become named sessions here."}
          </p>
        : days.map(day => <section key={day.key} aria-label={day.label} className="space-y-2">
            <h3 className="px-0.5 text-caption font-medium text-muted-foreground">{day.label}</h3>
            <ul className="divide-y divide-border overflow-hidden rounded-panel border border-border-card bg-card">
              {day.sessions.map(session => <li key={session.id} className="flex items-start gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-baseline gap-x-2 text-ui text-foreground">
                    <span className="font-medium">{session.name}</span>
                    <span className="text-caption tabular-nums text-faint">{sessionSpan(session)} · {formatMinutes(session.minutes)}</span>
                  </p>
                  {session.summary && <p className="mt-0.5 text-caption text-muted-foreground">{session.summary}</p>}
                  {session.apps.length > 0 && <p className="mt-1 text-caption text-faint">{session.apps.join(", ")}</p>}
                </div>
                <Tip label={`Delete ${session.name}`}>
                  <Button
                    variant="destructive-quiet"
                    size="icon-2xs"
                    aria-label={`Delete ${session.name}`}
                    loading={removing === session.id}
                    disabled={removing !== undefined}
                    onClick={() => void remove(session)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </Button>
                </Tip>
              </li>)}
            </ul>
          </section>)}
  </div>;
}
