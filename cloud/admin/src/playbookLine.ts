/**
 * What an agent reads for a team rule (#1440): the line the desktop puts in
 * every chat (`taste::chat_rules::team_line`) and the section's byte cap
 * (`memory_packet::team_section`). The Worker's `playbook-measure.ts` has the
 * same; a test keeps the two equal.
 */

export const TEAM_HEADING =
  "Team rules your organization's admins set, cited by id. Required ones are locked. Follow them when you work in this repository:\n";

const encoder = new TextEncoder();
export const bytesOf = (text: string) => encoder.encode(text).length;

/** A body on one line, as the desktop puts it in a chat. */
export const renderBody = (body: string) =>
  body
    .split(/[\n\r]/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ");

/** The verb the desktop puts before a rule's text. */
export const verbOf = (ruleKind: string | null) => (ruleKind === "review_avoid" ? "Avoid" : "Prefer");

/** One rule's line in the chat, without its newline. */
export function teamLine(rule: { id: string; required: boolean; owner_name: string | null; path_globs: string[]; rule_kind: string | null; text: string }): string {
  const owner = rule.owner_name ? ` (${renderBody(rule.owner_name)})` : "";
  const paths = rule.path_globs.length > 0 ? ` (paths: ${rule.path_globs.join(", ")})` : "";
  return `[${rule.id.slice(0, 8)}] ${rule.required ? "required team rule" : "team rule"}${owner}${paths}: ${verbOf(rule.rule_kind)}: ${renderBody(rule.text)}`;
}
