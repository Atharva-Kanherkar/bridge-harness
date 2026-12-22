import type { Plugin } from "vite";

/** Opacities of text (`ink`), tints (`wash`) and buttons (`fill`) per color, and of whole elements (`dim`). */
export interface Fades {
  ink: Record<string, number[]>;
  wash: Record<string, number[]>;
  fill: Record<string, number[]>;
  dim: number[];
}
export function fadeKind(property: string, color: string, percent: number): "ink" | "wash" | "fill" | null;
export function nameFades(css: string): string;
export function scanFades(root: string): Fades;
export function themeFades(): Plugin;
