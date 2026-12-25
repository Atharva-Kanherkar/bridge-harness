// Memory, Activity, Work sessions: the stretches of work Bridge Everywhere
// saw, named, by day. Search reads names, summaries and apps; deleting a
// session deletes what Everywhere kept from it.

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DisclosureRow, Reveal } from "@/components/ui/disclosure";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../api";
import { formatMinutes, groupSessionsByDay, sessionSpan } from "../everywhere";
import { friendlyError } from "../errors";
import type { EverywhereWorkSession } from "../protocol/generated/protocol";
import { useLatest } from "../useLatest";
import type { Undo } from "../useUndo";
import { NoRows, RowGroup } from "./memory/sections";

/** How long typing settles before the search runs. */
const SEARCH_DELAY_MS = 200;
const rowKey = (id: string) => `session:${id}`;

export function MemorySessions({ query, undo, onError }: { query: string; undo: Undo; onError: (message: string) => void }) {
  // The clock is read when a list arrives, not while rendering, so "Today"
  // means the day the list was fetched.
  const [loaded, setLoaded] = useState<{ sessions: EverywhereWorkSession[]; at: number }>();
  const report = useLatest(onError);

  const load = useCallback((text: string, live: () => boolean) => bridgeApi.listEverywhereSessions(text, 200)
    .then(result => { if (live()) setLoaded({ sessions: result.sessions, at: Date.now() }); })
    .catch(error => { if (live()) report.current(friendlyError(error, "Couldn't load your work sessions.")); }), [report]);

  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => void load(query.trim(), () => live), query ? SEARCH_DELAY_MS : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [load, query]);

  const days = loaded ? groupSessionsByDay(loaded.sessions, new Date(loaded.at)) : [];
  const shown = (session: EverywhereWorkSession) => !undo.hidden.has(rowKey(session.id));

  return <>
    <ScreenHeading title="What you worked on" description="Bridge Everywhere notices the apps you use and names each stretch of work. Delete one and Bridge forgets it." />
    {loaded === undefined ? <SkeletonRows label="Loading work sessions" rows={4} density="flush" />
      : days.length === 0 ? <NoRows>{query.trim() ? "No session matches that." : "No work sessions yet. With Everywhere on, the apps and windows you work in become named sessions here."}</NoRows>
      : days.map((day, index) => <RowGroup key={day.key} index={index} title={day.label} open={day.sessions.some(shown)}>
        {day.sessions.map(session => <Reveal key={session.id} open={shown(session)}>
          <DisclosureRow title={session.name} meta={<>
            {session.summary && <span className="block">{session.summary}</span>}
            <span className="block tabular-nums">{[...session.apps.length > 0 ? [session.apps.join(", ")] : [], sessionSpan(session), formatMinutes(session.minutes)].join(" · ")}</span>
          </>} end={<Button variant="destructive-ghost" size="compact" aria-label={`Delete ${session.name}`} onClick={() => undo.later({
            ids: [rowKey(session.id)], message: "Session deleted", failure: "Couldn't delete that session.",
            run: () => bridgeApi.deleteEverywhereHistory({ kind: "session", id: session.id }),
          })}>Delete</Button>} />
        </Reveal>)}
      </RowGroup>)}
  </>;
}
