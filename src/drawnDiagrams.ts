/**
 * Diagrams already drawn, by source and colors, so one that comes back on
 * screen (a chat reopened, a row scrolled to again) is there at its full
 * height at once instead of growing out of a placeholder. Bounded by count
 * and by size, least recently shown first out.
 */
export class DrawnDiagrams {
  private readonly drawings = new Map<string, string>();
  private held = 0;

  constructor(private readonly maxDrawings = 60, private readonly maxCharacters = 4_000_000) {}

  get(code: string, colors: string): string | undefined {
    const key = this.key(code, colors);
    const svg = this.drawings.get(key);
    if (svg === undefined) return undefined;
    this.drawings.delete(key);
    this.drawings.set(key, svg);
    return svg;
  }

  set(code: string, colors: string, svg: string) {
    this.drop(this.key(code, colors));
    if (svg.length > this.maxCharacters) return;
    this.drawings.set(this.key(code, colors), svg);
    this.held += svg.length;
    while (this.drawings.size > this.maxDrawings || this.held > this.maxCharacters) this.drop(this.drawings.keys().next().value!);
  }

  clear() {
    this.drawings.clear();
    this.held = 0;
  }

  get size() { return this.drawings.size; }

  private key(code: string, colors: string) { return `${colors}\n${code}`; }

  private drop(key: string) {
    this.held -= this.drawings.get(key)?.length ?? 0;
    this.drawings.delete(key);
  }
}

export const drawnDiagrams = new DrawnDiagrams();
