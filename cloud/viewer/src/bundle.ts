import { splitBundlePieces, type BundlePiece } from "@/artifactBundle";
import type { SharedSnapshot } from "@/components/interactive/stores";

export interface BundleImage {
  shortHash: string;
  sha256: string;
  mime: string;
  width?: number | null;
  height?: number | null;
}

export interface BundleColumn {
  id: string;
  name: string;
  type: string;
}

export interface BundleDatabase {
  blockId: string;
  title: string;
  viewKind?: string;
  columns: BundleColumn[];
  rows: { id: string; title: string; cells: Record<string, unknown> }[];
  truncated: boolean;
  totalRows: number;
}

export interface BundleApp {
  blockId: string;
  appId: string;
  version: number;
  blockContentHash: string;
  name: string;
  intent: string;
  server: string;
  reads: string[];
  writes: string[];
  viewHtml: string;
  sampleArgs?: unknown;
  snapshot?: { at: string; calls: { tool: string; arguments: unknown; result: unknown }[] };
}

export interface Bundle {
  schema: number;
  title: string;
  markdown: string;
  features: string[];
  databases: BundleDatabase[];
  apps: BundleApp[];
  images: BundleImage[];
  sharedSnapshot?: unknown;
}

export type Piece = BundlePiece;

export function isBundle(value: unknown): value is Bundle {
  const bundle = value as Partial<Bundle> | null;
  return (
    typeof bundle === "object" &&
    bundle !== null &&
    bundle.schema === 1 &&
    typeof bundle.markdown === "string" &&
    Array.isArray(bundle.features) &&
    Array.isArray(bundle.images) &&
    Array.isArray(bundle.databases)
  );
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

export function bundleApp(bundle: Bundle, blockId: string): BundleApp | null {
  const found = (Array.isArray(bundle.apps) ? bundle.apps : []).find((entry) => (entry as Partial<BundleApp> | null)?.blockId === blockId) as Partial<BundleApp> | undefined;
  if (!found) return null;
  const text = ["blockId", "appId", "blockContentHash", "name", "intent", "server", "viewHtml"] as const;
  if (!text.every((field) => typeof found[field] === "string") || !strings(found.reads) || !strings(found.writes)) return null;
  const snapshot = found.snapshot;
  const keptOk = snapshot === undefined || (typeof snapshot === "object" && snapshot !== null && typeof snapshot.at === "string" && Array.isArray(snapshot.calls) && snapshot.calls.every((call) => typeof call?.tool === "string"));
  return keptOk ? (found as BundleApp) : { ...(found as BundleApp), snapshot: undefined };
}

export function splitPieces(markdown: string, interactive = false): Piece[] {
  return splitBundlePieces(markdown, { notices: true, interactive });
}

export function sharedSnapshotOf(bundle: Bundle): SharedSnapshot {
  const value = bundle.sharedSnapshot;
  const isRecord = (candidate: unknown): candidate is Record<string, unknown> => !!candidate && typeof candidate === "object" && !Array.isArray(candidate);
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
      .map(([blockId, rows]) => [blockId, Object.fromEntries(Object.entries(rows).filter((row): row is [string, string] => typeof row[1] === "string"))]),
  );
}
