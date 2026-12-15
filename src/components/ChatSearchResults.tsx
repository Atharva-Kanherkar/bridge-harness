// "In conversations": the sidebar's cross-chat search cards.
//
// The title filter above answers "which chat is called that"; these cards
// answer "which chat talked about that". Each card is one click target that
// opens the chat. The footer says what Enter will do, so the deep stage is
// discoverable without knowing it exists.

import { Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";
import type { ChatSearchHit, SearchChatsResult } from "../protocol/generated/protocol";
import { HarnessMark } from "./harnessMarks";
import { chatListTime } from "./sidebarChats";
import { SkeletonRows } from "@/components/ui/skeleton";

function hitTime(hit: ChatSearchHit, now: number): string | null {
  const at = Date.parse(hit.lastActiveAt);
  return chatListTime(Number.isFinite(at) ? at : null, now);
}

function footer(result: SearchChatsResult | undefined, deepRunning: boolean, loading: boolean): string | null {
  if (deepRunning || loading || !result) return null;
  if (result.stage === "index_fallback") return result.detail ?? "Showing the index's matches.";
  if (result.stage === "model") return result.hits.length ? "Enter opens the first match." : null;
  if (!result.hits.length) {
    return result.deepAvailable ? "No direct matches. Press Enter to search deeper." : result.detail ?? null;
  }
  if (result.confident || !result.deepAvailable) {
    return result.detail && !result.confident ? `${result.detail} Enter opens the first match.` : "Enter opens the first match.";
  }
  return "Not sure which one? Press Enter to search deeper.";
}

export function ChatSearchResults({
  query,
  result,
  loading,
  deepRunning,
  error,
  notice,
  activeSessionId,
  now,
  onOpen,
}: {
  /** The words the section is answering, trimmed. */
  query: string;
  result?: SearchChatsResult;
  loading: boolean;
  deepRunning: boolean;
  error?: string;
  /** A chosen hit that could not be opened. */
  notice?: string | null;
  activeSessionId?: string;
  now: number;
  /** The whole hit: an archived chat opens in its reader, not by ID alone. */
  onOpen: (hit: ChatSearchHit) => void;
}) {
  const hits = result?.hits ?? [];
  const note = notice ?? error ?? footer(result, deepRunning, loading);
  return (
    <section aria-label="In conversations" aria-busy={loading || deepRunning} className="mb-3 flex flex-col gap-0.5">
      <div className="flex h-7 items-center gap-1.5 px-2">
        <Search size={13} strokeWidth={1.6} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="text-meta font-medium tracking-snug text-muted-foreground">In conversations</span>
      </div>
      <ul className={cn("flex flex-col gap-0.5 transition-opacity", deepRunning && "opacity-60")}>
        {hits.map(hit => {
          const time = hitTime(hit, now);
          const active = hit.sessionId === activeSessionId;
          return (
            <li key={hit.sessionId}>
              <Tip label={hit.title} side="right"><RowButton
                size="bare"
                tone="selection"
                onClick={() => onOpen(hit)}
                aria-current={active ? "page" : undefined}
                active={active}
              ><span className="flex w-full min-w-0 flex-col gap-0.5 px-2 py-1.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <HarnessMark harness={hit.harness} size={12} className="shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-ui leading-4 tracking-snug text-foreground">{hit.title}</span>
                  {time && <span className="shrink-0 text-caption tabular-nums text-faint">{time}</span>}
                </span>
                {hit.snippet && <span className="line-clamp-2 text-caption leading-3.5 text-muted-foreground">{hit.snippet}</span>}
                <span className="flex min-w-0 items-center gap-1.5 text-caption leading-3.5 text-faint">
                  <span className="truncate">{hit.why}</span>
                  {(hit.archived || hit.ended) && <span className="shrink-0">· {hit.archived ? "archived" : "ended"}</span>}
                </span>
              </span></RowButton></Tip>
            </li>
          );
        })}
      </ul>
      {/* One status line for the wait, faded in after a beat so a fast
          answer never flashes it; the bars under it are decoration. */}
      {loading && hits.length === 0 && <div role="status" className="flex animate-skeleton-in flex-col gap-1 px-2 py-1">
        <p className="text-ui leading-5 text-foreground">Searching for “{query}”…</p>
        <SkeletonRows rows={3} framed={false} density="menu" className="-mx-2" />
      </div>}
      {deepRunning && <SkeletonRows label="Searching conversations" rows={hits.length ? 1 : 3} framed={false} density="menu" />}
      {note && <p role="status" className="px-2 py-1 text-caption leading-relaxed text-muted-foreground/70">{note}</p>}
    </section>
  );
}
