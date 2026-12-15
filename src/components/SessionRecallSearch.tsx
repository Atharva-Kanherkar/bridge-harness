import { useEffect, useRef, useState, useLayoutEffect } from "react";
import { Search, X } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { SearchSessionEntriesResult, SessionRecallHit } from "../types";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Input } from "@/components/ui/input";
import { SkeletonRows } from "@/components/ui/skeleton";
import { useResetOnChange } from "../useResetOnChange";

export type SessionRecallSearchProps = {
  sessionId: string;
  search?: (sessionId: string, query: string, limit?: number | null, offset?: number | null) => Promise<SearchSessionEntriesResult>;
  onClose: () => void;
  onJump: (entryId: string) => void;
};

/** One page. A long forest is paged rather than truncated, so a match late in
 *  a thousand-turn session is reachable instead of merely absent. */
export const RECALL_PAGE_SIZE = 20;

// One function for every render: a default made inline was a new `search`
// each render, which re-ran the search effect after every state change.
const searchEntries: NonNullable<SessionRecallSearchProps["search"]> = (id, query, limit, offset) => bridgeApi.searchSessionEntries(id, query, limit, offset);

export function SessionRecallSearch({
  sessionId,
  search = searchEntries,
  onClose,
  onJump,
}: SessionRecallSearchProps) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SessionRecallHit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  // Bumped whenever the query or session changes. A page request captures it
  // and drops its answer if it is no longer current: clicking Show more and
  // then editing the query used to append the old query's hits to the new
  // results, which reads as a search finding things it did not find.
  const generation = useRef(0);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // A new query or chat retires the old matches before they paint: no row,
  // Show more or error of the old words stays to be clicked. The page counter
  // moves in the same commit, so a late Show more lands nowhere.
  useResetOnChange([query, search, sessionId], () => {
    setHits([]);
    setHasMore(false);
    setLoadingMore(false);
    setStatus(query.trim() ? "loading" : "idle");
    setError(null);
  });
  useLayoutEffect(() => { generation.current += 1; }, [query, search, sessionId]);
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) return;
    let cancelled = false;
    const handle = window.setTimeout(() => {
      void search(sessionId, trimmed, RECALL_PAGE_SIZE, 0)
        .then(result => {
          if (cancelled) return;
          setHits(result.hits);
          // An older daemon does not send the flag; no flag means no further
          // page, which is exactly the behavior before paging existed.
          setHasMore(result.hasMore ?? false);
          setStatus("ready");
          setError(null);
        })
        .catch(cause => {
          if (cancelled) return;
          setHits([]);
          setHasMore(false);
          setStatus("error");
          setError(friendlyError(cause, "Couldn't search this chat."));
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [query, search, sessionId]);

  return (
    <div className="shrink-0 border-b border-border px-3 py-2 sm:px-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
        <div className="flex items-center gap-2">
          <label className="u-glass-soft flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-ui">
            <Search size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <Input unstyled size="bare"
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              autoFocus
              placeholder="Search this chat…"
              aria-label="Search this chat"
              className="min-w-0 flex-1"
            />
          </label>
          <Button variant="quiet" size="icon-sm" className="shrink-0"
            onClick={onClose}
            aria-label="Close search"
          >
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </Button>
        </div>
        <p className="text-caption text-muted-foreground">This search stays in this chat. It does not look at other sessions or account memory.</p>
        {status === "error" && error && <p className="text-meta text-destructive">{error}</p>}
        {status === "loading" && hits.length === 0 && <SkeletonRows label="Searching this chat" rows={3} framed={false} density="menu" />}
        {status === "ready" && hits.length === 0 && (
          <p className="text-meta text-muted-foreground">No matches in this chat.</p>
        )}
        {hits.length > 0 && (
          <ul className="max-h-48 overflow-y-auto">
            {hits.map(hit => (
              <li key={hit.entryId}>
                <RowButton size="bare" tone="default" shape="card"
                  onClick={() => onJump(hit.entryId)}><span className="flex w-full flex-col gap-0.5 px-2 py-1.5">
                  <span className="font-mono text-caption text-muted-foreground">{hit.kind} · #{hit.sequence}</span>
                  <span className="line-clamp-2 text-ui text-foreground">{hit.snippet}</span>
                </span></RowButton>
              </li>
            ))}
          </ul>
        )}
        {hasMore && (
          <Button variant="quiet" size="xs" className="self-start"
            disabled={loadingMore}
            loading={loadingMore}
            onClick={() => {
              const requested = generation.current;
              setLoadingMore(true);
              void search(sessionId, query.trim(), RECALL_PAGE_SIZE, hits.length)
                .then(result => {
                  if (requested !== generation.current) return;
                  // Append rather than replace: paging is reading further, not
                  // searching again.
                  setHits(current => [...current, ...result.hits]);
                  setHasMore(result.hasMore ?? false);
                })
                .catch(cause => {
                  if (requested !== generation.current) return;
                  setStatus("error");
                  setError(friendlyError(cause, "Couldn't load more results."));
                })
                // Always cleared: a superseded request leaves no page in
                // flight for the new query, so holding the button disabled
                // would strand it.
                .finally(() => setLoadingMore(false));
            }}
          >Show more</Button>
        )}
      </div>
    </div>
  );
}
