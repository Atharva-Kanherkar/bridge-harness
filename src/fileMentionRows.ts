export interface MentionPathParts {
  name: string;
  folder: string;
}

export type MatchRange = readonly [start: number, end: number];

export interface MentionMatch {
  name?: MatchRange;
  folder?: MatchRange;
}

export interface MarkedSegment {
  text: string;
  marked: boolean;
}

export function splitMentionPath(path: string): MentionPathParts {
  const slash = path.lastIndexOf("/");
  if (slash === -1) return { name: path, folder: "" };
  return { name: path.slice(slash + 1), folder: path.slice(0, slash) };
}

export function mentionMatch(path: string, query: string): MentionMatch {
  const needle = query.toLowerCase();
  if (!needle) return {};
  const { name, folder } = splitMentionPath(path);
  const inName = name.toLowerCase().indexOf(needle);
  if (inName !== -1) return { name: clamp([inName, inName + needle.length], name.length) };
  const at = path.toLowerCase().indexOf(needle);
  if (at === -1) return {};
  const end = at + needle.length;
  const nameStart = path.length - name.length;
  const match: { name?: MatchRange; folder?: MatchRange } = {};
  if (folder && at < folder.length) match.folder = clamp([at, Math.min(end, folder.length)], folder.length);
  if (end > nameStart) match.name = clamp([Math.max(at, nameStart) - nameStart, end - nameStart], name.length);
  return match;
}

export function markSegments(text: string, range?: MatchRange): MarkedSegment[] {
  if (!range || range[1] <= range[0]) return text ? [{ text, marked: false }] : [];
  const [start, end] = clamp(range, text.length);
  return [
    { text: text.slice(0, start), marked: false },
    { text: text.slice(start, end), marked: true },
    { text: text.slice(end), marked: false },
  ].filter(segment => segment.text.length > 0);
}

function clamp([start, end]: MatchRange, length: number): MatchRange {
  return [Math.max(0, Math.min(start, length)), Math.max(0, Math.min(end, length))];
}
