// Search in one chat: the words the desktop and the phone show for a match.
// Pure, so the phone shares it.

/** One page. A long forest is paged rather than truncated, so a match late in
 *  a thousand-turn session is reachable instead of merely absent. */
export const RECALL_PAGE_SIZE = 20;

export const RECALL_UNAVAILABLE = "That message isn't loaded in this view.";

const ROLE_NAMES: Record<string, string> = {
  "user.message": "You",
  "assistant.message": "Assistant",
  "worker.result": "Worker result",
  compaction: "Summary",
  checkpoint: "Checkpoint",
  "branch.summary": "Branch summary",
};

/** Who said it, in words: the entry kinds recall indexes, and a plain name
 *  for any kind a newer daemon adds. */
export function recallRole(kind: string): string {
  return ROLE_NAMES[kind] ?? "Event";
}

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 31_536_000_000],
  ["month", 2_592_000_000],
  ["week", 604_800_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "12 minutes ago", in the reader's language. Empty for a bad timestamp. */
export function recallTime(iso: string, now: number, locale?: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const delta = at - now;
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, size] of UNITS) {
    if (Math.abs(delta) >= size) return format.format(Math.round(delta / size), unit);
  }
  return format.format(0, "second");
}

/** "2 of 3", "2 of 20 loaded" while more pages exist, or a plain count
 *  before any match is current. */
export function recallPosition(active: number, loaded: number, hasMore: boolean): string {
  const total = hasMore ? `${loaded} loaded` : String(loaded);
  if (active < 0) return hasMore ? total : `${loaded} ${loaded === 1 ? "match" : "matches"}`;
  return `${active + 1} of ${total}`;
}
