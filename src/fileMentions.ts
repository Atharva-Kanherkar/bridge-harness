const SAFE_FILE_MENTION = /^[A-Za-z0-9._/-]+$/;
const ACTIVE_MENTION = /(^|\s)@(?:("(?:\\.|[^"\\])*)|([^\s"]*))$/;

export function fileMentionQuery(text: string): string | undefined {
  const match = ACTIVE_MENTION.exec(text);
  if (!match) return undefined;
  if (match[2] == null) return match[3];
  const quotedBody = match[2].slice(1);
  try {
    return JSON.parse(`"${quotedBody}"`) as string;
  } catch {
    return quotedBody;
  }
}

export function formatFileMention(path: string): string {
  return SAFE_FILE_MENTION.test(path) ? `@${path}` : `@${JSON.stringify(path)}`;
}

export function applyFileMention(text: string, path: string): string {
  return text.replace(ACTIVE_MENTION, (_match, lead: string) => `${lead}${formatFileMention(path)} `);
}

/**
 * Append a mention for a file the user picked outright.
 *
 * Distinct from `applyFileMention`, which replaces the `@token` being typed.
 * Nothing is being replaced here — the user chose a file from a dialog, so the
 * reference is added to whatever they had written, and their draft is left
 * intact.
 */
export function appendFileMention(text: string, path: string): string {
  const separator = text.length === 0 || /\s$/.test(text) ? "" : " ";
  return `${text}${separator}${formatFileMention(path)} `;
}

export function appendFileMentions(text: string, paths: readonly string[]): string {
  return paths.reduce(appendFileMention, text);
}

export type MentionCandidate = { path: string; lowerPath: string; lowerBase: string };

export function mentionCandidates(files: readonly string[]): MentionCandidate[] {
  return files.map(path => {
    const lowerPath = path.toLowerCase();
    return { path, lowerPath, lowerBase: lowerPath.split("/").pop() ?? lowerPath };
  });
}

/** The files the `@` menu offers for `query`: name or path prefixes first, then shorter paths. */
export function rankFileMentions(candidates: readonly MentionCandidate[], query: string, limit = 50): string[] {
  const lower = query.toLowerCase();
  return candidates
    .filter(file => !lower || file.lowerPath.includes(lower))
    .sort((a, b) => {
      const aPrefix = lower ? Number(a.lowerBase.startsWith(lower) || a.lowerPath.startsWith(lower)) : 0;
      const bPrefix = lower ? Number(b.lowerBase.startsWith(lower) || b.lowerPath.startsWith(lower)) : 0;
      if (aPrefix !== bPrefix) return bPrefix - aPrefix;
      return a.path.length - b.path.length || a.path.localeCompare(b.path);
    })
    .slice(0, limit)
    .map(file => file.path);
}
