// "In conversations": the sidebar's cross-chat search cards.
//
// The title filter above answers "which chat is called that"; these cards
// answer "which chat talked about that". The cards are the options of the
// search field's list: arrows in the field choose one and Enter opens it, and
// each card is still one click target. Two chats can share a title, so each
// card names its project and marks the words that matched. Search deeper sits
// outside the list as its own button, because it may run a model.

import { Archive, ArrowDown, ArrowUp, CornerDownLeft, ScanSearch, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";
import type { ChatSearchHit, SearchChatsResult } from "../protocol/generated/protocol";
import { canSearchDeeper } from "../chatSearch";
import { queryTerms } from "../searchMarks";
import { HarnessMark } from "./harnessMarks";
import { MarkedText } from "./MarkedText";
import { chatListTime } from "./sidebarChats";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";

export const CHAT_SEARCH_LIST_ID = "chat-search-results";
const META_PART = "flex min-w-0 max-w-full items-center before:inline-block before:w-3 before:shrink-0 before:text-center before:content-['·'_/_'']";
// The dots are drawn, not read; a listener hears commas instead.
const SAID_APART = <span className="sr-only">, </span>;
export const chatSearchOptionId = (index: number) => `chat-search-result-${index}`;

function hitTime(hit: ChatSearchHit, now: number): string | null {
  const at = Date.parse(hit.lastActiveAt);
  return chatListTime(Number.isFinite(at) ? at : null, now);
}

/** What the server said about this answer, in its own words: why the deep
 *  stage is off, or why its answer fell back to the index. */
function serverDetail(result: SearchChatsResult | undefined): string | null {
  if (!result) return null;
  if (result.stage === "index_fallback") return result.detail ?? "Showing the index's matches.";
  return result.detail ?? null;
}

export function ChatSearchResults({
  query,
  result,
  loading,
  deepRunning,
  error,
  notice,
  activeSessionId,
  selectedIndex,
  titleMatches,
  now,
  onOpen,
  onSearchDeeper,
  onRetry,
}: {
  /** The words the section is answering, trimmed. */
  query: string;
  result?: SearchChatsResult;
  loading: boolean;
  deepRunning: boolean;
  error?: string;
  /** A chosen hit that could not be opened. */
  notice?: string | null;
  /** The chat on screen. Drawn apart from the keyboard selection. */
  activeSessionId?: string;
  /** The card the field's arrows have chosen; -1 for none. */
  selectedIndex: number;
  /** The title filter below found chats, so an empty answer here is not an
   *  empty search and needs no message of its own. */
  titleMatches: boolean;
  now: number;
  /** The whole hit: an archived chat opens in its reader, not by ID alone. */
  onOpen: (hit: ChatSearchHit) => void;
  onSearchDeeper: () => void;
  /** Ask the index again after it failed. */
  onRetry: () => void;
}) {
  const hits = result?.hits ?? [];
  const terms = result?.terms.length ? result.terms : queryTerms(query);
  const settled = !loading && !deepRunning;
  const detail = settled ? serverDetail(result) : null;
  // The sidebar's one empty state: both searches settled and found nothing.
  const empty = settled && !error && !!result && hits.length === 0 && !titleMatches;
  const deeper = !loading && canSearchDeeper(result);
  return (
    <section aria-label="In conversations" aria-busy={loading || deepRunning} className="mb-3 flex flex-col gap-0.5">
      <div className="flex h-7 items-center gap-1.5 px-2">
        <Search size={13} strokeWidth={1.6} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-meta font-medium tracking-snug text-muted-foreground">In conversations</span>
        {hits.length > 0 && <span className="shrink-0 text-caption tabular-nums text-muted-foreground">{hits.length} shown</span>}
      </div>
      {hits.length > 0 && <ul id={CHAT_SEARCH_LIST_ID} role="listbox" aria-label="Matching chats" className={cn("flex flex-col gap-0.5 transition-opacity", deepRunning && "opacity-60")}>
        {hits.map((hit, index) => {
          const time = hitTime(hit, now);
          const current = hit.sessionId === activeSessionId;
          return (
            <li key={hit.sessionId} role="none">
              <Tip label={hit.title} side="right"><RowButton
                id={chatSearchOptionId(index)}
                role="option"
                aria-selected={index === selectedIndex}
                aria-current={current ? "page" : undefined}
                tabIndex={-1}
                size="bare"
                tone="default"
                shape="card"
                onClick={() => onOpen(hit)}
              ><span className="flex w-full min-w-0 flex-col gap-0.5 px-2 py-1.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <HarnessMark harness={hit.harness} size={12} className="shrink-0 text-muted-foreground" />
                  <span className={cn("min-w-0 flex-1 truncate text-ui leading-4 tracking-snug text-foreground", current && "font-medium")}>{hit.title}</span>
                  {current && <span className="size-1.5 shrink-0 rounded-full bg-foreground" role="img" aria-label="Open now" />}
                  {time && <span className="shrink-0 text-caption tabular-nums text-faint">{time}</span>}
                </span>
                {/* Wraps rather than truncates: the project and the state are
                    what tell two same-titled chats apart. Each part brings
                    its own dot, and the dot of a part that starts a line
                    falls in the clipped margin, so no line opens with one. */}
                <span className="block overflow-hidden text-caption leading-4 text-muted-foreground">
                  <span className="-ml-3 flex flex-wrap items-center">
                    {hit.workspaceTitle && <span className={META_PART}><span className="truncate">{hit.workspaceTitle}</span></span>}
                    <span className={META_PART}>{hit.workspaceTitle && SAID_APART}{hit.why}</span>
                    {hit.archived
                      ? <span className={META_PART}>{SAID_APART}<Archive size={11} strokeWidth={1.7} aria-hidden="true" className="mr-1" />Archived</span>
                      : hit.ended && <span className={META_PART}>{SAID_APART}Ended</span>}
                  </span>
                </span>
                {hit.snippet && <span className="line-clamp-2 text-caption leading-3.5 text-muted-foreground"><MarkedText text={hit.snippet} terms={terms} /></span>}
              </span></RowButton></Tip>
            </li>
          );
        })}
      </ul>}
      {hits.length > 0 && <div aria-hidden="true" className="flex items-center justify-between gap-2 px-2 pt-1.5 text-caption text-muted-foreground">
        <span className="flex items-center gap-1"><Kbd look="app"><ArrowUp /></Kbd><Kbd look="app"><ArrowDown /></Kbd><span className="pl-0.5">Select</span></span>
        <span className="flex items-center gap-1"><Kbd look="app"><CornerDownLeft /></Kbd><span className="pl-0.5">Open</span></span>
      </div>}
      {/* One status for the wait, faded in after a beat so a fast answer
          never flashes it. The region names it once; the line and bars
          under it are what a sighted reader sees. */}
      {loading && hits.length === 0 && <SkeletonRegion label={`Searching for “${query}”…`} className="flex flex-col gap-1 px-2 py-1">
        <p aria-hidden="true" className="text-ui leading-5 text-foreground">Searching for “{query}”…</p>
        <SkeletonRows rows={3} framed={false} density="menu" />
      </SkeletonRegion>}
      {deepRunning && <SkeletonRows label="Searching conversations" rows={hits.length ? 1 : 3} framed={false} density="menu" />}
      {empty && <div role="status" className="flex flex-col gap-1 px-2 py-1">
        <p className="text-ui leading-5 text-foreground">No matches for “{query}”.</p>
        <p className="text-caption leading-relaxed text-muted-foreground">Try a shorter phrase or check the spelling.</p>
        {detail && <p className="text-caption leading-relaxed text-muted-foreground">{detail}</p>}
      </div>}
      {error && <div role="status" className="flex flex-wrap items-center gap-x-2 px-2 py-1">
        <p className="text-caption leading-relaxed text-muted-foreground">{error}</p>
        {!result && <Button variant="quiet" size="xs" onClick={onRetry}>Retry</Button>}
      </div>}
      {!empty && !error && detail && <p role="status" className="px-2 py-1 text-caption leading-relaxed text-muted-foreground/70">{detail}</p>}
      {notice && <p role="status" className="px-2 py-1 text-caption leading-relaxed text-muted-foreground">{notice}</p>}
      {deeper && <div className="mx-2 mt-2 flex flex-col gap-2 border-t border-border pt-3">
        <Button variant="outline" size="sm" className="w-full" onClick={onSearchDeeper} disabled={deepRunning} loading={deepRunning}>
          <ScanSearch strokeWidth={1.6} aria-hidden="true" />Search deeper
        </Button>
        <p className="text-caption leading-relaxed text-muted-foreground">May use a model to find related chats.</p>
      </div>}
    </section>
  );
}
