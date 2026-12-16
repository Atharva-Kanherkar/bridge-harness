import { useEffect, useRef, useState, useLayoutEffect } from "react";
import { ArrowDown, ArrowUp, CornerDownLeft, Search, X } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { SearchSessionEntriesResult, SessionRecallHit } from "../types";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { RowButton } from "@/components/ui/row";
import { Input } from "@/components/ui/input";
import { SkeletonRows } from "@/components/ui/skeleton";
import { useResetOnChange } from "../useResetOnChange";
import { useNow } from "../useNow";
import { queryTerms } from "../searchMarks";
import { MarkedText } from "./MarkedText";

export type SessionRecallSearchProps = {
  sessionId: string;
  search?: (sessionId: string, query: string, limit?: number | null, offset?: number | null) => Promise<SearchSessionEntriesResult>;
  onClose: () => void;
  /** Reveal the entry in the open chat. Resolves false when its row cannot
   *  be shown there (not loaded, or on another branch); the chat and branch
   *  are never changed to reach it. */
  onJump: (entryId: string) => boolean | void | Promise<boolean | void>;
};

/** One page. A long forest is paged rather than truncated, so a match late in
 *  a thousand-turn session is reachable instead of merely absent. */
export const RECALL_PAGE_SIZE = 20;

export const RECALL_UNAVAILABLE = "That message isn't loaded in this view.";

const ROLE_NAMES: Record<string, string> = {
  "user.message": "You",
  "assistant.message": "Assistant",
  "worker.result": "Worker result",
  compaction: "Summary",
  checkpoint: "Checkpoint",
  "branch.summary": "Branch summary",
};

/** Who said it, in words: the entry kinds recall indexes, and a plain name
 *  for any kind a newer daemon adds. */
export function recallRole(kind: string): string {
  return ROLE_NAMES[kind] ?? "Event";
}

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 31_536_000_000],
  ["month", 2_592_000_000],
  ["week", 604_800_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "12 minutes ago", in the reader's language. Empty for a bad timestamp. */
export function recallTime(iso: string, now: number, locale?: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const delta = at - now;
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, size] of UNITS) {
    if (Math.abs(delta) >= size) return format.format(Math.round(delta / size), unit);
  }
  return format.format(0, "second");
}

/** "2 of 3", "2 of 20 loaded" while more pages exist, or a plain count
 *  before any match is current. */
export function recallPosition(active: number, loaded: number, hasMore: boolean): string {
  const total = hasMore ? `${loaded} loaded` : String(loaded);
  if (active < 0) return hasMore ? total : `${loaded} ${loaded === 1 ? "match" : "matches"}`;
  return `${active + 1} of ${total}`;
}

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
  // The current match, by entry: a page appended below never moves it.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  // Bumped whenever the query or session changes. A page request captures it
  // and drops its answer if it is no longer current: clicking Show more and
  // then editing the query used to append the old query's hits to the new
  // results, which reads as a search finding things it did not find.
  const generation = useRef(0);
  const listRef = useRef<HTMLUListElement>(null);
  const now = useNow(60_000);
  const active = activeId ? hits.findIndex(hit => hit.entryId === activeId) : -1;
  const terms = queryTerms(query);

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
    setActiveId(null);
    setUnavailable(false);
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

  useEffect(() => {
    if (active < 0) return;
    listRef.current?.querySelector(`[data-recall-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  // Make a match current and reveal it in the chat. A row the chat cannot
  // show is reported, never reached by switching chat or branch.
  const goTo = (hit: SessionRecallHit) => {
    const requested = generation.current;
    setActiveId(hit.entryId);
    setUnavailable(false);
    void Promise.resolve(onJump(hit.entryId)).then(shown => {
      if (requested === generation.current && shown === false) setUnavailable(true);
    });
  };

  // The next page, appended. Resolves with the new hits, or null when the
  // query moved on or the page failed; the current match stays either way.
  const loadMore = async (): Promise<SessionRecallHit[] | null> => {
    const requested = generation.current;
    setLoadingMore(true);
    try {
      const result = await search(sessionId, query.trim(), RECALL_PAGE_SIZE, hits.length);
      if (requested !== generation.current) return null;
      // Append rather than replace: paging is reading further, not
      // searching again.
      setHits(current => [...current, ...result.hits]);
      setHasMore(result.hasMore ?? false);
      setError(null);
      return result.hits;
    } catch (cause) {
      if (requested === generation.current) setError(friendlyError(cause, "Couldn't load more results."));
      return null;
    } finally {
      // Always cleared: a superseded request leaves no page in flight for
      // the new query, so holding the button disabled would strand it.
      setLoadingMore(false);
    }
  };

  const step = async (direction: 1 | -1) => {
    if (!hits.length || loadingMore) return;
    if (direction === -1) {
      goTo(hits[active <= 0 ? hits.length - 1 : active - 1]);
      return;
    }
    if (active < hits.length - 1) {
      goTo(hits[active + 1]);
      return;
    }
    // Past the last loaded match: read one more page when there is one,
    // otherwise wrap to the first.
    if (!hasMore) {
      goTo(hits[0]);
      return;
    }
    const added = await loadMore();
    if (added?.length) goTo(added[0]);
  };

  const position = hits.length ? recallPosition(active, hits.length, hasMore) : null;

  return (
    <div className="shrink-0 border-b border-border px-3 py-2 sm:px-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
        <div className="flex items-center gap-2">
          <label className="u-glass-soft flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg pl-2.5 pr-1 text-ui">
            <Search size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <Input unstyled size="bare"
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void step(event.shiftKey ? -1 : 1);
              }}
              autoFocus
              placeholder="Search this chat…"
              aria-label="Search this chat"
              className="min-w-0 flex-1"
            />
            {position && <span className="shrink-0 px-1 text-meta tabular-nums text-muted-foreground" aria-live="polite">{position}</span>}
            <Button variant="quiet" size="icon-xs" className="shrink-0"
              disabled={!hits.length || loadingMore}
              onClick={() => void step(-1)}
              aria-label="Previous match"
            >
              <ArrowUp size={14} strokeWidth={1.8} aria-hidden="true" />
            </Button>
            <Button variant="quiet" size="icon-xs" className="shrink-0"
              disabled={!hits.length || loadingMore}
              onClick={() => void step(1)}
              aria-label="Next match"
            >
              <ArrowDown size={14} strokeWidth={1.8} aria-hidden="true" />
            </Button>
          </label>
          <Button variant="quiet" size="icon-sm" className="shrink-0"
            onClick={onClose}
            aria-label="Close search"
          >
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </Button>
        </div>
        <div className="flex items-center justify-between gap-3">
          <p className="text-caption text-muted-foreground">This chat only</p>
          <span aria-hidden="true" className="flex items-center gap-1.5 text-caption text-muted-foreground">
            <Kbd look="app"><CornerDownLeft /></Kbd><span className="pr-1.5">Next</span>
            <Kbd look="app"><span>⇧</span><CornerDownLeft /></Kbd><span>Previous</span>
          </span>
        </div>
        {error && <p className="text-meta text-destructive">{error}</p>}
        {unavailable && <p role="status" className="text-meta text-muted-foreground">{RECALL_UNAVAILABLE}</p>}
        {status === "loading" && hits.length === 0 && <SkeletonRows label="Searching this chat" rows={3} framed={false} density="menu" />}
        {status === "ready" && hits.length === 0 && (
          <p className="text-meta text-muted-foreground">No matches in this chat.</p>
        )}
        {hits.length > 0 && (
          <ul ref={listRef} className="max-h-48 overflow-y-auto">
            {hits.map((hit, index) => {
              const when = recallTime(hit.createdAt, now);
              return (
                <li key={hit.entryId}>
                  <RowButton size="bare" tone="default" shape="card"
                    data-recall-index={index}
                    aria-current={index === active ? "true" : undefined}
                    onClick={() => goTo(hit)}><span className="flex w-full min-w-0 flex-col gap-0.5 px-2 py-1.5">
                    <span className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
                      <span className="shrink-0">{recallRole(hit.kind)}</span>
                      {when && <><span aria-hidden="true">·</span><time dateTime={hit.createdAt} className="min-w-0 truncate">{when}</time></>}
                      <span className="ml-auto shrink-0 pl-2 tabular-nums">#{hit.sequence}</span>
                    </span>
                    <span className="line-clamp-2 text-ui text-foreground"><MarkedText text={hit.snippet} terms={terms} /></span>
                  </span></RowButton>
                </li>
              );
            })}
          </ul>
        )}
        {hasMore && (
          <Button variant="quiet" size="xs" className="self-start"
            disabled={loadingMore}
            loading={loadingMore}
            onClick={() => void loadMore()}
          >Show more</Button>
        )}
      </div>
    </div>
  );
}
