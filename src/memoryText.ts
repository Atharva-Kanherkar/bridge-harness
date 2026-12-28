// A memory's words as the Memory screens show them, on the Mac and the phone.

export const ACCOUNT_SCOPE = "account:local";
/** Mirrors the contract cap in bridge-protocol's memory messages. */
export const MAX_MEMORY_BODY_CHARS = 4000;

/**
 * How long a body is *to the ledger*: trimmed, counted in code points. A
 * JavaScript `.length` counts UTF-16 units, so an emoji would score two and a
 * trailing newline would score at all, and the screen would refuse bodies the
 * server accepts. Mirrors `require_body` in memory_ledger.
 */
export function bodyLength(text: string): number {
  return [...text.trim()].length;
}

export const KINDS = ["preference", "fact", "decision", "constraint"] as const;
export type Kind = typeof KINDS[number];
const KIND_LABEL: Record<Kind, string> = { preference: "Preference", fact: "Fact", decision: "Decision", constraint: "Constraint" };
const KIND_PLURAL: Record<Kind, string> = { preference: "Preferences", fact: "Facts", decision: "Decisions", constraint: "Constraints" };
export const kindLabel = (kind: string) => KIND_LABEL[kind as Kind] ?? kind;

export type RuleKind = "code_prefer" | "review_prefer" | "review_avoid";
/** Who follows a rule, and how. */
export const RULE_KIND: Record<RuleKind, string> = {
  code_prefer: "Agents: do it this way",
  review_prefer: "Reviews: raise this",
  review_avoid: "Reviews: don't raise this",
};
export const ruleKindLabel = (kind: string) => RULE_KIND[kind as RuleKind] ?? kind;

/** `project:owner/repo` as `owner/repo`; the account scope as every project. */
export const placeLabel = (scopeKey: string) => scopeKey.startsWith("project:") ? scopeKey.slice("project:".length) : scopeKey === ACCOUNT_SCOPE ? "Every project" : scopeKey;
export const kindPlural = (kind: string) => KIND_PLURAL[kind as Kind] ?? kind;
export const KIND_OPTIONS = KINDS.map(kind => ({ value: kind as string, label: KIND_LABEL[kind] }));

/** The longest text a row shows as its title. */
const MAX_TITLE = 220;

/** A memory's text as one row title. `cut` says that some of it, or its line
 *  breaks, are only in the opened row. The title never changes with opening. */
export function rowTitle(body: string): { title: string; cut: boolean } {
  const text = body.trim();
  const line = text.replace(/\s+/g, " ");
  if ([...line].length <= MAX_TITLE) return { title: line, cut: text.includes("\n") };
  const start = [...line].slice(0, MAX_TITLE).join("");
  const space = start.lastIndexOf(" ");
  return { title: `${(space > MAX_TITLE / 2 ? start.slice(0, space) : start).trimEnd()}…`, cut: true };
}

