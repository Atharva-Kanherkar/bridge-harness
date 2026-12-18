const KIND_LABELS: Record<string, string> = {
  openai: "OpenAI key",
  anthropic: "Anthropic key",
  github: "GitHub token",
  slack: "Slack token",
  notion: "Notion key",
  bearer: "Bearer token",
  jwt: "JWT",
  credential_assignment: "Credential",
};

export const keyKindLabel = (kind: string): string => KIND_LABELS[kind] ?? "API key";

export const DEFAULT_KEY_SITES: Record<string, string[]> = {
  openai: ["api.openai.com"],
  anthropic: ["api.anthropic.com"],
  github: ["api.github.com", "uploads.github.com"],
  slack: ["slack.com"],
  notion: ["api.notion.com"],
};

export const DEFAULT_KEY_NAMES: Record<string, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  github: "GITHUB_TOKEN",
  slack: "SLACK_TOKEN",
  notion: "NOTION_API_KEY",
};

export function guessKeyKind(value: string): string {
  const key = value.trim();
  if (key.startsWith("sk-ant-")) return "anthropic";
  if (key.startsWith("sk-")) return "openai";
  if (/^(github_pat_|gh[pousr]_)/.test(key)) return "github";
  if (/^xox[baprs]-/.test(key)) return "slack";
  if (/^(secret|ntn)_/.test(key)) return "notion";
  return "custom";
}

export const isValidKeyName = (name: string): boolean => /^[A-Z][A-Z0-9_]{1,63}$/.test(name.trim());

export const toKeyName = (input: string): string => input.toUpperCase().replace(/[^A-Z0-9_]+/g, "_");

export const parseSites = (input: string): string[] =>
  input.split(/[\s,]+/).map(site => site.trim()).filter(Boolean);

export const SECRET_PLACEHOLDER = /(\[secret:[A-Za-z0-9_]{1,80}\])/g;
export const placeholderReference = (token: string): string | undefined =>
  /^\[secret:([A-Za-z0-9_]{1,80})\]$/.exec(token)?.[1];
