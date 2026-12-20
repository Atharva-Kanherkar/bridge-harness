import { AppScreen } from "@/components/AppScreen";
import { Skeleton, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";

export function TrailListSkeleton({ rows = 4 }: { rows?: number }) {
  return <SkeletonRows label="Loading trails" rows={rows} lead="icon" trailing />;
}

export function TrailTimelineSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <SkeletonRegion label="Loading trail" className="flex flex-col">
      <Skeleton className="mb-4 ml-10 h-2.5 w-28" />
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} data-skeleton-row="" className="flex gap-3 pb-6">
          <Skeleton index={row} className="size-7 shrink-0 rounded-full" />
          <span className="flex min-w-0 flex-1 flex-col gap-2 pt-1.5">
            <span className="flex items-center gap-3">
              <Skeleton index={row} width="title" />
              <Skeleton index={row} className="ml-auto h-2.5 w-9 shrink-0" />
              <span className="size-5 shrink-0" />
            </span>
            <Skeleton index={row} width="meta" />
          </span>
        </div>
      ))}
    </SkeletonRegion>
  );
}

export function TrailBriefSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <SkeletonRegion label="Loading the brief">
      <span className="flex flex-col gap-3">
        {Array.from({ length: rows }, (_, row) => (
          <span key={row} className="flex items-center gap-2">
            <Skeleton index={row} className="size-3 shrink-0 rounded" />
            <Skeleton index={row + 1} width="title" />
          </span>
        ))}
      </span>
    </SkeletonRegion>
  );
}

export function TrailRailSkeleton() {
  return (
    <div aria-hidden="true" className="space-y-5">
      <div className="border-b border-foreground/8 pb-5 last:border-0">
        <Skeleton className="mb-4 h-2.5 w-32" />
        <span className="flex flex-col gap-3">
          {[0, 1, 2].map(row => (
            <span key={row} className="flex items-center gap-2">
              <Skeleton index={row} className="size-3 shrink-0 rounded" />
              <Skeleton index={row + 1} width="title" />
            </span>
          ))}
        </span>
      </div>
      <div className="border-b border-foreground/8 pb-5 last:border-0">
        <Skeleton className="mb-4 h-2.5 w-12" />
        <Skeleton index={1} className="w-1/2" />
      </div>
    </div>
  );
}

export function TrailHeaderSkeleton() {
  return (
    <span aria-hidden="true" className="flex flex-col gap-3">
      <Skeleton className="h-6 w-2/5" />
      <span className="flex gap-2">
        <Skeleton className="h-6 w-20 rounded-md" />
        <Skeleton className="h-6 w-28 rounded-md" />
        <Skeleton className="h-6 w-16 rounded-md" />
      </span>
    </span>
  );
}

export function TrailBodySkeleton() {
  return (
    <div className="flex flex-col gap-12 @min-[900px]/main:flex-row">
      <div className="min-w-0 flex-1"><TrailTimelineSkeleton /></div>
      <div className="w-full shrink-0 @min-[900px]/main:w-72"><TrailRailSkeleton /></div>
    </div>
  );
}

export function TrailsScreenSkeleton({ trailOpen }: { trailOpen: boolean }) {
  return <AppScreen app="trails">
    {trailOpen ? <><div className="mb-6"><TrailHeaderSkeleton /></div><TrailBodySkeleton /></> : <TrailListSkeleton />}
  </AppScreen>;
}
