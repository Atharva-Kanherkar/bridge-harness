// A published version (docs/artifacts.md, D3) and the pieces the viewer draws
// it in. Bridge's chat renderer draws the Markdown, with math, Mermaid and
// diagrams; the blocks only a notes page has (drawings, toggles, embedded
// databases, images, links to other pages) are split out here first, and
// `html` and `app` blocks become a notice: the viewer never runs a page's code.

import { splitBundlePieces, type BundlePiece } from "@/artifactBundle";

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

/** The page split into pieces, in order. Fenced code is never looked inside. */
export function splitPieces(markdown: string): Piece[] {
  return splitBundlePieces(markdown, { notices: true });
}
