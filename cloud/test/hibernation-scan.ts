/**
 * A12: the static half of the hibernation guard. A Durable Object that keeps a
 * timer or accepts a socket itself never sleeps, and an awake object bills
 * duration for as long as it stays up.
 */

/** The Durable Object sources the guard reads, and the helpers only they import. */
export const GUARDED_SOURCES = [
  "src/page-room.ts",
  "src/owner-catalog.ts",
  "src/live-frames.ts",
  "src/room-comments.ts",
  "src/room-storage.ts",
  "pages/src/purge-queue.ts",
] as const;

export interface Violation {
  file: string;
  line: number;
  rule: "set_interval" | "set_timeout" | "raw_accept";
  text: string;
}

/** The source with comments blanked out, keeping line numbers. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/**
 * Every line that would keep the object awake. A `setTimeout` is allowed only
 * when it aborts an outbound fetch (`controller.abort()` on the same line).
 */
export function scanForWakers(file: string, source: string): Violation[] {
  const found: Violation[] = [];
  withoutComments(source)
    .split("\n")
    .forEach((text, index) => {
      const line = index + 1;
      if (/\bsetInterval\s*\(/.test(text)) found.push({ file, line, rule: "set_interval", text: text.trim() });
      if (/\bsetTimeout\s*\(/.test(text) && !/\.abort\(\)/.test(text)) found.push({ file, line, rule: "set_timeout", text: text.trim() });
      if (/\.accept\s*\(\s*\)/.test(text)) found.push({ file, line, rule: "raw_accept", text: text.trim() });
    });
  return found;
}
