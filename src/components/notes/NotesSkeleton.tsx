import { clsx } from "clsx";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { AppScreen } from "../AppScreen";

const LIST_OPEN_KEY = "bridge.notes.listOpen";
export const readListOpen = () => { try { return localStorage.getItem(LIST_OPEN_KEY) !== "0"; } catch { return true; } };
export const writeListOpen = (open: boolean) => { try { localStorage.setItem(LIST_OPEN_KEY, open ? "1" : "0"); } catch { } };

const ROW_TITLES = ["w-3/5", "w-2/5", "w-1/2", "w-3/4", "w-2/5", "w-2/3"] as const;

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

export function NoteTabsSkeleton({ className }: { className?: string }) {
  return <span aria-hidden="true" className={clsx("flex h-control items-center", className)}><Skeleton className="h-2.5 w-16" /></span>;
}

export function NotePageSkeleton({ title }: { title?: string | null }) {
  return <SkeletonRegion label={title ? `Opening ${title}` : "Opening the page"} className="flex-1">
    <div className="mx-auto w-full max-w-note px-4 pb-24 pt-7 @min-[540px]/main:px-6 @min-[760px]/main:px-12 @min-[760px]/main:pt-12">
      <span className="mb-3 flex h-5 items-center"><Skeleton className="h-2.5 w-40" /></span>
      {title
        ? <p aria-hidden="true" className="m-0 break-words font-reading text-note-title font-semibold text-foreground">{title}</p>
        : <span className="flex h-8 items-center"><Skeleton className="h-6 w-3/5" /></span>}
      <div className="mt-3 flex h-control items-center gap-5">{["w-20", "w-16"].map(width => <span key={width} className={clsx("block", width)}><Skeleton index={1} className="h-2.5 w-full" /></span>)}</div>
      {[["w-full", "w-11/12", "w-full", "w-2/5"], ["w-10/12", "w-full", "w-3/5"]].map((lines, block) => <div key={block} className="mt-8 flex flex-col gap-3.5">
        {lines.map((width, line) => <span key={line} className={clsx("block", width)}><Skeleton index={2 + block * 2 + Math.floor(line / 2)} className="w-full" /></span>)}
      </div>)}
    </div>
  </SkeletonRegion>;
}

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
