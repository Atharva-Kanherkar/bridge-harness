export const TEAM_HEADING =
  "Team rules your organization's admins set, cited by id. Required ones are locked. Follow them when you work in this repository:\n";

const encoder = new TextEncoder();
export const bytesOf = (text: string) => encoder.encode(text).length;

export const renderBody = (body: string) =>
  body
    .split(/[\n\r]/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ");

export const verbOf = (ruleKind: string | null) => (ruleKind === "review_avoid" ? "Avoid" : "Prefer");

export function teamLine(rule: { id: string; required: boolean; owner_name: string | null; path_globs: string[]; rule_kind: string | null; text: string }): string {
  const owner = rule.owner_name ? ` (${renderBody(rule.owner_name)})` : "";
  const paths = rule.path_globs.length > 0 ? ` (paths: ${rule.path_globs.join(", ")})` : "";
  return `[${rule.id.slice(0, 8)}] ${rule.required ? "required team rule" : "team rule"}${owner}${paths}: ${verbOf(rule.rule_kind)}: ${renderBody(rule.text)}`;
}
