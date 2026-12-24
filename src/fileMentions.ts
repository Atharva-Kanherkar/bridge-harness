const SAFE_FILE_MENTION = /^[A-Za-z0-9._/-]+$/;
const ACTIVE_MENTION = /(^|\s)@(?:("(?:\\.|[^"\\])*)|([^\s"]*))$/;

/** What is typed so far of the `@` mention the caret is in. A selection is not a caret. */
export function fileMentionQuery(text: string, start = text.length, end = start): string | undefined {
  const match = start === end ? ACTIVE_MENTION.exec(text.slice(0, start)) : null;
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

/** Swap the `@` mention the caret is in for `path`, and say where the caret goes. */
export function insertFileMention(text: string, path: string, caret = text.length): { text: string; caret: number } {
  const typed = text.slice(0, caret);
  const match = ACTIVE_MENTION.exec(typed);
  if (!match) return { text, caret };
  const before = `${typed.slice(0, match.index)}${match[1]}${formatFileMention(path)} `;
  // The caret can sit inside the token: the rest of it goes too.
  const rest = text.slice(caret).replace(match[2] == null ? /^[^\s"]*/ : /^(?:\\.|[^"\\\n])*"/, "").replace(/^ /, "");
  return { text: before + rest, caret: before.length };
}

/**
 * Append a mention for a file the user picked outright.
 *
 * Distinct from `insertFileMention`, which replaces the `@token` being typed.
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
