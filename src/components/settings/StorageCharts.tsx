import { useRef } from "react";
import { ChevronRight, File, Folder, FolderCode, FolderDown, FolderOpen, Images, Library, Package, Video } from "lucide-react";
import { cn } from "@/lib/utils";
import { diskBytes } from "../../diskSpace";
import type { DiskEntry, DiskListing, DiskOverview } from "../../types";
import { squarify } from "../../usageGeometry";
import { RowButton } from "../ui/row";
import { useMeasuredSize } from "../missionControl/useMeasuredSize";
import { Tip } from "../ui/tooltip";
import { StatusPill } from "./kit";

export const APPLICATIONS = "/Applications";

export function incomplete(listing: DiskListing) {
  return listing.measuring || listing.entries.some(entry => entry.partial || entry.sizeBytes == null);
}

function measured(listing: DiskListing | null) {
  if (!listing || listing.unreadable) return "Unavailable";
  if (listing.measuring) return listing.sizeBytes ? `${diskBytes(listing.sizeBytes)} so far` : "Pending";
  return (incomplete(listing) ? "≥ " : "") + diskBytes(listing.sizeBytes);
}

/** Capacity comes from macOS. Folder scans can be incomplete, and shared or
 * purgeable blocks can push their sum above reported usage. In that case
 * show only used vs available on the ring and keep the raw sizes alongside. */
export function DiskSummary({ overview, home, apps, onRoot }: {
  overview: DiskOverview | null;
  home: DiskListing | null;
  apps: DiskListing | null;
  onRoot: (path: string | null) => void;
}) {
  const volume = overview?.volume;
  if (!volume?.totalBytes) return null;
  const { usedBytes, freeBytes, totalBytes } = volume;
  const percent = (bytes: number) => bytes * 100 / totalBytes;
  const homeSize = home?.sizeBytes ?? 0;
  const appsSize = apps?.sizeBytes ?? 0;
  const remainder = usedBytes - homeSize - appsSize;
  const incompleteScan = !home || !apps || home.unreadable || apps.unreadable || incomplete(home) || incomplete(apps);
  const locations = [
    { name: "Home", path: null, size: measured(home), color: "bg-ctx-1" },
    { name: "Applications", path: APPLICATIONS, size: measured(apps), color: "bg-ctx-2" },
    { name: incompleteScan ? "Unclassified" : "Other used", path: "/", size: diskBytes(remainder), color: "bg-ctx-3" },
  ];
  return <section aria-label="Disk" className="flex flex-col items-center gap-5 border-y border-foreground/8 py-5 @sm/storage:flex-row @xl/storage:gap-8">
    <div className="relative size-32 shrink-0 @xl/storage:size-40">
      <svg viewBox="0 0 100 100" className="size-full -rotate-90" fill="none" aria-hidden="true">
        <g strokeWidth="10">
          <circle cx="50" cy="50" r="44" className="stroke-foreground/10" />
          <circle cx="50" cy="50" r="44" pathLength="100" strokeDasharray={`${percent(usedBytes)} 100`} className="stroke-ctx-3" />
          {remainder >= 0 && <>
            <circle cx="50" cy="50" r="44" pathLength="100" strokeDasharray={`${percent(homeSize + appsSize)} 100`} className="stroke-ctx-2" />
            <circle cx="50" cy="50" r="44" pathLength="100" strokeDasharray={`${percent(homeSize)} 100`} className="stroke-ctx-1" />
          </>}
        </g>
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-display text-title font-semibold tabular-nums tracking-tight text-foreground @xl/storage:text-3xl">{Math.round(percent(usedBytes))}%</span>
        <span className="text-meta text-muted-foreground">used</span>
      </div>
    </div>
    <div className="w-full min-w-0 flex-1">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-display text-title font-semibold tracking-tight text-foreground @xl/storage:text-3xl">{diskBytes(usedBytes)}</span>
        <span className="text-ui text-muted-foreground">used of {diskBytes(totalBytes)}</span>
        {percent(usedBytes) > 90 && <StatusPill tone="warning">Nearly full</StatusPill>}
      </div>
      <div className="mt-3 grid gap-x-5 @xl/storage:grid-cols-2">
        {locations.map(({ name, path, size, color }) => {
          const other = path === "/";
          if (other && remainder < 0) return null;
          return <RowButton key={name} size="bare" className="min-h-7" onClick={() => onRoot(path)}
            aria-label={`Explore ${other ? "whole disk" : name} · ${size}`}>
            <span className={cn("size-2.5 shrink-0 rounded-sm", color)} />
            <span className="min-w-0 flex-1 truncate text-ui">{name}</span>
            <span className="text-meta tabular-nums">{size}</span>
            <ChevronRight size={12} className="text-muted-foreground" aria-hidden="true" />
          </RowButton>;
        })}
        <div className="flex min-h-7 items-center gap-2 pr-5 text-ui">
          <span className="size-2.5 rounded-sm bg-foreground/10" />
          <span className="flex-1">Available</span>
          <span className="text-meta tabular-nums">{diskBytes(freeBytes)}</span>
        </div>
      </div>
      {remainder >= 0 && incompleteScan && <p className="mt-2 text-meta text-muted-foreground">Unclassified space includes system files and folders Bridge hasn’t measured.</p>}
      {remainder < 0 && <p className="mt-2 text-meta text-muted-foreground">Shared or purgeable files can make folder sizes exceed disk usage.</p>}
    </div>
  </section>;
}

// Both views use the same rank and the same six context colours.
export const SERIES = [
  { bar: "bg-ctx-1", tile: "bg-ctx-1/20 ring-ctx-1/40 group-hover:bg-ctx-1/30", ink: "text-ctx-1" },
  { bar: "bg-ctx-2", tile: "bg-ctx-2/20 ring-ctx-2/40 group-hover:bg-ctx-2/30", ink: "text-ctx-2" },
  { bar: "bg-ctx-3", tile: "bg-ctx-3/20 ring-ctx-3/40 group-hover:bg-ctx-3/30", ink: "text-ctx-3" },
  { bar: "bg-ctx-4", tile: "bg-ctx-4/20 ring-ctx-4/40 group-hover:bg-ctx-4/30", ink: "text-ctx-4" },
  { bar: "bg-ctx-5", tile: "bg-ctx-5/20 ring-ctx-5/40 group-hover:bg-ctx-5/30", ink: "text-ctx-5" },
  { bar: "bg-ctx-6", tile: "bg-ctx-6/20 ring-ctx-6/40 group-hover:bg-ctx-6/30", ink: "text-ctx-6" },
];

export const isFolder = (entry: DiskEntry) => entry.kind === "directory" || entry.kind === "package";

function iconFor(entry: DiskEntry) {
  if (entry.kind === "package") return Package;
  if (!isFolder(entry)) return File;
  switch (entry.name) {
    case "Library": return Library;
    case "Downloads": return FolderDown;
    case "Movies": return Video;
    case "Pictures": return Images;
    case "code": case "Developer": return FolderCode;
    case "Documents": return FolderOpen;
    default: return Folder;
  }
}

export function shareLabel(bytes: number, total: number) {
  const percent = bytes * 100 / total;
  if (percent >= 99.5 && bytes < total) return ">99%";
  return percent < 1 && bytes > 0 ? "<1%" : `${Math.round(percent)}%`;
}

/** The map compares the largest items. Tiny siblings stay in the ranked list
 * instead of making an oversized "other" tile in a wide directory. */
export function FolderMap({ listing, onOpen, onLocate }: {
  listing: DiskListing;
  onOpen: (path: string) => void;
  onLocate: (path: string) => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const { width } = useMeasuredSize(area);
  // Keep the tiles squarish even when the assistant rail is dragged wide.
  // Fit as many leading items as can display a name and a size on two lines.
  const available = width || 672;
  const bounds = { x: 0, y: 0, w: Math.min(available, 480), h: 260 };
  const items = listing.entries.slice(0, SERIES.length).map(item => ({ item, value: item.sizeBytes ?? 0 }));
  let tiles = squarify(items, bounds);
  while (tiles.length > 1 && tiles.some(tile => tile.w * available / bounds.w < 52 || tile.h < 58)) {
    items.pop();
    tiles = squarify(items, bounds);
  }
  const shown = tiles.reduce((sum, tile) => sum + tile.value, 0);
  return <div ref={area} role="group" aria-label="Largest items by size" className="mb-3">
    <div className={cn("relative", tiles.length === 1 ? "h-32" : "h-60 @xl/storage:h-72")}>
      {tiles.map(({ item, value, x, y, w, h }, index) => {
        const folder = isFolder(item);
        const Icon = iconFor(item);
        const size = (item.partial ? "≥ " : "") + diskBytes(value);
        const share = shareLabel(value, listing.sizeBytes);
        const label = `${folder ? "Open" : "Locate"} ${item.name} · ${size} · ${share} of measured space`;
        return <div key={item.path} className="absolute p-0.5" style={{ left: `${100 * x / bounds.w}%`, top: `${100 * y / bounds.h}%`, width: `${100 * w / bounds.w}%`, height: `${100 * h / bounds.h}%` }}>
          <Tip label={label}>
            <RowButton size="bare" tone="plain" className="group h-full" aria-label={label}
              onClick={() => folder ? onOpen(item.path) : onLocate(item.path)}>
              <span className={cn("@container/tile flex size-full flex-col justify-center overflow-hidden rounded-lg text-foreground ring-1 ring-inset transition-colors", SERIES[index].tile)}>
                {h >= 120 && tiles.length > 1 && <span className="hidden items-center justify-between px-4 pt-4 @min-[124px]/tile:flex">
                  <Icon aria-hidden="true" size={20} className={SERIES[index].ink} />
                  <span className="text-meta font-medium tabular-nums text-foreground/75">{share}</span>
                </span>}
                <span className={cn("mt-auto flex flex-col px-1 py-2 @min-[124px]/tile:px-4", h >= 90 && "@min-[124px]/tile:py-4")}>
                  <span className="truncate text-caption font-medium @min-[90px]/tile:text-ui @min-[124px]/tile:text-body @min-[190px]/tile:text-heading">{item.name}</span>
                  <span className="truncate text-caption tabular-nums text-foreground/80 @min-[124px]/tile:text-ui @min-[190px]/tile:text-body">{size}</span>
                </span>
              </span>
            </RowButton>
          </Tip>
        </div>;
      })}
    </div>
    {shown < listing.sizeBytes && <p className="mt-1.5 text-caption text-muted-foreground">Largest {tiles.length === 1 ? "item" : `${tiles.length} items`} · {shareLabel(shown, listing.sizeBytes)} of measured space</p>}
  </div>;
}
