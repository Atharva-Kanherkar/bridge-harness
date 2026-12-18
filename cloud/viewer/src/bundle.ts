// A published version (docs/artifacts.md, D3) and the pieces the viewer draws
// it in. Bridge's chat renderer draws the Markdown, with math, Mermaid and
// diagrams; the blocks only a notes page has (drawings, toggles, embedded
// databases, images, links to other pages) are split out here first. `html`
// blocks run in a sandboxed frame on another origin when this site has one
// (A9), and are a notice otherwise; `app` blocks are a notice.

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

export interface Bundle {
  schema: number;
  title: string;
  markdown: string;
  features: string[];
  databases: BundleDatabase[];
  apps: unknown[];
  images: BundleImage[];
  /** Each HTML block's `shared` state when the version was published; absent when there was none or too much. */
  sharedSnapshot?: unknown;
}

export type Piece = BundlePiece;

/** Whether a fetched value is a bundle this viewer can draw. */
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

/** The page split into pieces, in order. Fenced code is never looked inside.
 *  `interactive` runs `html` blocks instead of showing the notice. */
export function splitPieces(markdown: string, interactive = false): Piece[] {
  return splitBundlePieces(markdown, { notices: true, interactive });
}

/** The published `shared` state, keeping only `{ blockId: { key: text } }`. */
export function sharedSnapshotOf(bundle: Bundle): SharedSnapshot {
  const value = bundle.sharedSnapshot;
  const isRecord = (candidate: unknown): candidate is Record<string, unknown> => !!candidate && typeof candidate === "object" && !Array.isArray(candidate);
  if (!isRecord(value)) return {};
  // `fromEntries` makes own properties, so a key named `__proto__` stays data.
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
      .map(([blockId, rows]) => [blockId, Object.fromEntries(Object.entries(rows).filter((row): row is [string, string] => typeof row[1] === "string"))]),
  );
}
