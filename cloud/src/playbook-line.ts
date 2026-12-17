// What an agent reads for a team rule (#1440), shared by the Worker and the console's parity test.

/**
 * The desktop's team section (`taste::chat_rules`, `memory_packet::team_section`):
 * its heading, one line a rule, capped at 2,000 UTF-8 bytes. A rule whose line
 * does not fit is left out of the chat, so a reviewer is shown the same sum.
 */
export const TEAM_HEADING =
  "Team rules your organization's admins set, cited by id. Required ones are locked. Follow them when you work in this repository:\n";
export const TEAM_RULES_MAX_BYTES = 2000;

const encoder = new TextEncoder();
export const bytesOf = (text: string) => encoder.encode(text).length;

/** A body on one line, as the desktop puts it in a chat. */
export const renderBody = (body: string) =>
  body
    .split(/[\n\r]/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ");

/** One rule's line in the chat, without its newline: what an agent reads. */
export function teamLine(rule: { id: string; required: boolean; owner_name: string | null; path_globs: string[]; rule_kind: string | null; text: string }): string {
  const owner = rule.owner_name ? ` (${renderBody(rule.owner_name)})` : "";
  const paths = rule.path_globs.length > 0 ? ` (paths: ${rule.path_globs.join(", ")})` : "";
  const verb = rule.rule_kind === "review_avoid" ? "Avoid" : "Prefer";
  return `[${rule.id.slice(0, 8)}] ${rule.required ? "required team rule" : "team rule"}${owner}${paths}: ${verb}: ${renderBody(rule.text)}`;
}
