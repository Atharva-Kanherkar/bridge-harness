export const IMPORT_SOURCE_LABELS: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  conductor: "Conductor",
  t3code: "T3 Code",
  orca: "Orca",
  superset: "Superset",
  cursor: "Cursor",
};

export function importSourceLabel(tool: string | undefined | null): string {
  if (!tool) return "Claude Code";
  return IMPORT_SOURCE_LABELS[tool] ?? tool;
}

export function importedChatBadge(tool: string | undefined, fingerprint: string | undefined): string {
  return `Imported · ${importSourceLabel(tool)}${fingerprint ? ` · ${fingerprint.slice(0, 12)}…` : ""}`;
}

export const CONTINUATION_LEAVES_BEHIND = "Unfinished tool calls, background processes and hidden reasoning stay behind.";

export function continuationNotice(continuation: { mode: string; reason?: string | null }, tool?: string | null): { headline: string; detail: string } {
  const label = importSourceLabel(tool);
  if (continuation.mode === "native") {
    return { headline: `Continues the ${label} session`, detail: `Your message opens a new chat that resumes it. ${CONTINUATION_LEAVES_BEHIND}` };
  }
  const reason = continuation.reason?.trim() || `${label} cannot resume it.`;
  return { headline: "Starts a new chat with this history", detail: `${reason} ${CONTINUATION_LEAVES_BEHIND}` };
}
