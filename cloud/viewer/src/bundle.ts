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

/** A published app block (`PublishedAppBlock`): its view and tools, never the author's connection. */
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

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/** One bundle entry as an app block, or null when it does not read as one.
 *  A snapshot that is not made of the block's own reads is dropped. */
function readApp(entry: unknown): BundleApp | null {
  if (typeof entry !== "object" || entry === null) return null;
  const found = entry as Partial<BundleApp>;
  const text = ["blockId", "appId", "blockContentHash", "name", "intent", "server", "viewHtml"] as const;
  if (!text.every((field) => typeof found[field] === "string") || typeof found.version !== "number" || !strings(found.reads) || !strings(found.writes)) return null;
  const reads = found.reads;
  const snapshot = found.snapshot;
  const keptOk =
    snapshot === undefined ||
    (typeof snapshot === "object" &&
      snapshot !== null &&
      typeof snapshot.at === "string" &&
      Array.isArray(snapshot.calls) &&
      snapshot.calls.every((call) => typeof call?.tool === "string" && reads.includes(call.tool) && call.arguments !== undefined && call.result !== undefined));
  return keptOk ? (found as BundleApp) : { ...(found as BundleApp), snapshot: undefined };
}

/** Each bundle's app blocks by id, read once, so a block gets the same object on every render. */
const appsOf = new WeakMap<Bundle, Map<string, BundleApp>>();

/** The app block `blockId` of a bundle, when it reads as one. Malformed
 *  entries are left out first, and of two entries for one id the first that
 *  reads as an app block counts, as in Bridge (`cloud_sync/shared.rs`). */
export function bundleApp(bundle: Bundle, blockId: string): BundleApp | null {
  let apps = appsOf.get(bundle);
  if (!apps) {
    apps = new Map();
    for (const entry of Array.isArray(bundle.apps) ? bundle.apps : []) {
      const app = readApp(entry);
      if (app && !apps.has(app.blockId)) apps.set(app.blockId, app);
    }
    appsOf.set(bundle, apps);
  }
  return apps.get(blockId) ?? null;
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
