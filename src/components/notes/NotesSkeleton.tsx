// The Notes screen before its data arrives: every placeholder is the shape of
// what replaces it, at the same place and size, so a page or a list fills in
// rather than jumping. Kept free of the editor and the database code, so App
// can draw `NotesScreenSkeleton` while the Notes chunk itself still loads.

import { clsx } from "clsx";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { AppScreen } from "../AppScreen";

const LIST_OPEN_KEY = "bridge.notes.listOpen";
/** Whether the notes list is shown beside the page (`toggle-notes-list`). */
export const readListOpen = () => { try { return localStorage.getItem(LIST_OPEN_KEY) !== "0"; } catch { return true; } };
/** Remember the list's visibility for the next visit. */
export const writeListOpen = (open: boolean) => { try { localStorage.setItem(LIST_OPEN_KEY, open ? "1" : "0"); } catch { /* storage off */ } };

// Ragged, like real titles; fixed so a re-render never reshuffles them.
const ROW_TITLES = ["w-3/5", "w-2/5", "w-1/2", "w-3/4", "w-2/5", "w-2/3"] as const;

/** Rows shaped like the list's `NoteRow`: a mark, then a title. */
export function NoteListSkeleton({ rows = 6, className }: { rows?: number; className?: string }) {
  return <SkeletonRegion label="Loading notes" className={className}>
    <div className="space-y-1">
      {Array.from({ length: rows }, (_, row) => <div key={row} data-skeleton-row="" className="flex h-9 items-center gap-2.5 px-2.5">
        <Skeleton index={row} className="size-4 shrink-0" />
        <span className={clsx("block", ROW_TITLES[row % ROW_TITLES.length])}><Skeleton index={row} className="h-2.5 w-full" /></span>
      </div>)}
    </div>
  </SkeletonRegion>;
}

/** The view's name before the system database is read. */
export function NoteTabsSkeleton({ className }: { className?: string }) {
  return <span aria-hidden="true" className={clsx("flex h-control items-center", className)}><Skeleton className="h-2.5 w-16" /></span>;
}

/**
 * The open page before its read lands, laid out like `NotePageView`'s article:
 * where it is, the title (in words when the list already knows it), the view
 * controls, then the prose.
 */
export function NotePageSkeleton({ title }: { title?: string | null }) {
  return <SkeletonRegion label={title ? `Opening ${title}` : "Opening the page"} className="mx-auto w-full max-w-[46rem] flex-1">
    <div className="px-4 pb-24 pt-7 @min-[540px]/main:px-6 @min-[760px]/main:px-12 @min-[760px]/main:pt-12">
      <span className="mb-3 flex h-5 items-center"><Skeleton className="h-2.5 w-40" /></span>
      {title
        ? <p aria-hidden="true" className="m-0 break-words font-display text-title font-semibold tracking-tight text-foreground">{title}</p>
        : <span className="flex h-8 items-center"><Skeleton className="h-6 w-3/5" /></span>}
      <div className="mt-3 flex h-control items-center gap-5">{["w-20", "w-16"].map(width => <span key={width} className={clsx("block", width)}><Skeleton index={1} className="h-2.5 w-full" /></span>)}</div>
      {[["w-full", "w-11/12", "w-full", "w-2/5"], ["w-10/12", "w-full", "w-3/5"]].map((lines, block) => <div key={block} className="mt-8 flex flex-col gap-3.5">
        {lines.map((width, line) => <span key={line} className={clsx("block", width)}><Skeleton index={2 + block * 2 + Math.floor(line / 2)} className="w-full" /></span>)}
      </div>)}
    </div>
  </SkeletonRegion>;
}

/**
 * The whole screen while the Notes code loads, so the first visit opens on
 * the toolbar and the list's outline rather than text in an empty pane.
 */
export function NotesScreenSkeleton() {
  return <AppScreen app="notes" fill crumbs={[{ label: "Pages" }]}>
    <aside aria-label="Notes list" className={clsx("flex min-h-0 w-full shrink-0 flex-col border-r border-foreground/8 pt-5 pb-3 md:w-54.5", readListOpen() ? "md:flex" : "md:hidden")}>
      <div aria-hidden="true" className="shrink-0 px-3">
        <div className="h-9 rounded-app bg-foreground/5" />
        <NoteTabsSkeleton className="mt-4 px-2.5" />
      </div>
      <div className="min-h-0 flex-1 overflow-hidden px-3 py-2"><NoteListSkeleton /></div>
      <div aria-hidden="true" className="shrink-0 px-3 pb-11"><div className="h-22 rounded-app bg-foreground/4" /></div>
    </aside>
    <main className="hidden min-w-0 flex-1 md:block" />
  </AppScreen>;
}
