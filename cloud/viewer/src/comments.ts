export interface WebAnchor {
  exact: string;
  prefix: string;
  suffix: string;
  start_utf16: number;
  end_utf16: number;
  version_hash?: string;
}

export interface WebComment {
  id: string;
  thread_id: string;
  parent_id: string | null;
  body: string;
  actor: string;
  author_name: string;
  label: string;
  mine: boolean;
  deleted: boolean;
  created_at: string;
}

export interface WebDispatch {
  id: string;
  comment_id: string;
  status: string;
  requested_by_name: string;
  waiting_for_owner: boolean;
  waiting_for_you: boolean;
  error_code?: string | null;
}

export interface WebThread {
  thread_id: string;
  anchor: WebAnchor | null;
  resolved: boolean;
  resolved_by_name: string | null;
  comments: WebComment[];
  dispatch: WebDispatch | null;
}

export interface WebComments {
  role: string;
  can_comment: boolean;
  can_resolve_any: boolean;
  can_send_to_agent: boolean;
  threads: WebThread[];
}

const QUOTE_MAX = 500;
const CONTEXT = 32;

function isComments(value: unknown): value is WebComments {
  const list = value as WebComments | null;
  return (
    typeof list === "object" &&
    list !== null &&
    typeof list.can_comment === "boolean" &&
    Array.isArray(list.threads) &&
    list.threads.every((thread) => typeof thread?.thread_id === "string" && Array.isArray(thread.comments))
  );
}

export class CommentError extends Error {
  constructor(message: string, readonly saved = false) {
    super(message);
  }
}

const REFUSALS: Record<string, string> = {
  dispatch_rate_limited: "Your comment is saved, but the agent has had too many requests. Try asking again later.",
  policy_refused: "Your organization doesn't let agents answer comments on this page.",
  forbidden: "You can't do that on this page.",
  not_found: "This page or comment is gone.",
  signed_out: "Sign in again to comment.",
};

async function send(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: init?.body ? { "content-type": "application/json" } : undefined,
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = (body as { error?: unknown } | null)?.error;
    throw new CommentError((typeof code === "string" && REFUSALS[code]) || "Couldn't save that. Try again.", code === "dispatch_rate_limited" && response.status === 429);
  }
  return body;
}

export const commentsApi = (artifactId: string) => {
  const base = `/api/a/${artifactId}/comments`;
  return {
    list: async (): Promise<WebComments | null> => {
      try {
        const body = await send(base);
        return isComments(body) ? body : null;
      } catch {
        return null;
      }
    },
    add: (body: { body: string; thread_id?: string; anchor?: WebAnchor; send_to_agent?: boolean }) =>
      send(base, { method: "POST", body: JSON.stringify(body) }),
    resolve: (threadId: string, resolved: boolean) => send(`${base}/${threadId}/resolve`, { method: "POST", body: JSON.stringify({ resolved }) }),
    dispatch: (commentId: string) => send(`${base}/${commentId}/dispatch`, { method: "POST", body: "{}" }),
  };
};

const BLOCKS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "PRE", "BLOCKQUOTE", "TR", "TD", "TH", "DIV", "FIGURE", "FIGCAPTION", "UL", "OL", "TABLE", "HR", "BR", "SUMMARY", "DETAILS"]);
const SKIPPED = "svg, script, style, .katex-mathml, [data-comment-skip]";

export interface PageText {
  text: string;
  at: ({ node: Text; offset: number } | null)[];
}

export function pageText(root: Node): PageText {
  let text = "";
  const at: PageText["at"] = [];
  const space = (node: Text | null, offset: number) => {
    if (text === "" || text.endsWith(" ")) return;
    text += " ";
    at.push(node ? { node, offset } : null);
  };
  const walk = (node: Node) => {
    if (node instanceof Element) {
      if (node.matches(SKIPPED)) return;
      const block = BLOCKS.has(node.tagName);
      if (block) space(null, 0);
      for (const child of node.childNodes) walk(child);
      if (block) space(null, 0);
      return;
    }
    if (!(node instanceof Text)) return;
    let offset = 0;
    for (const char of node.data) {
      if (/\s/.test(char)) space(node, offset);
      else {
        text += char;
        for (let unit = 0; unit < char.length; unit += 1) at.push({ node, offset: offset + unit });
      }
      offset += char.length;
    }
  };
  walk(root);
  return { text, at };
}

function indexOf(page: PageText, root: Node, container: Node, offset: number): number {
  const probe = document.createRange();
  for (let index = 0; index < page.at.length; index += 1) {
    const spot = page.at[index];
    if (!spot) continue;
    probe.setStart(spot.node, spot.offset);
    probe.collapse(true);
    if (probe.comparePoint(container, offset) <= 0) return index;
  }
  return page.text.length;
}

export function anchorFor(root: Node, range: Range, versionHash?: string): WebAnchor | null {
  if (!root.contains(range.commonAncestorContainer)) return null;
  const page = pageText(root);
  let start = indexOf(page, root, range.startContainer, range.startOffset);
  let end = Math.min(indexOf(page, root, range.endContainer, range.endOffset), start + QUOTE_MAX);
  while (start < end && page.text[start] === " ") start += 1;
  while (end > start && page.text[end - 1] === " ") end -= 1;
  if (end <= start) return null;
  return {
    exact: page.text.slice(start, end),
    prefix: page.text.slice(Math.max(0, start - CONTEXT), start),
    suffix: page.text.slice(end, end + CONTEXT),
    start_utf16: start,
    end_utf16: end,
    ...(versionHash ? { version_hash: versionHash } : {}),
  };
}

const MARKS = new Set(["*", "_", "`", "~", "|", "[", "]"]);

export function matchable(text: string): string {
  const lines = text.split("\n").map((line, index) => (index === 0 ? line : line.replace(/^\s*(?:(?:>|#{1,6}|[-*+]|\d{1,9}[.)])\s+)*(?:\[[ xX]\]\s+)?/, "")));
  let out = "";
  const joined = lines.join(" ");
  for (let index = 0; index < joined.length; index += 1) {
    const char = joined[index];
    if (char === "\\" && index + 1 < joined.length) {
      index += 1;
      out += joined[index];
    } else if (char === "]" && joined[index + 1] === "(") {
      const close = joined.indexOf(")", index);
      index = close < 0 ? joined.length : close;
    } else if (char === "!" && joined[index + 1] === "[") {
      continue;
    } else if (!MARKS.has(char)) {
      out += char;
    }
  }
  return out.replace(/\s+/g, " ");
}

function readable(page: PageText): { text: string; from: number[] } {
  let text = "";
  const from: number[] = [];
  for (let index = 0; index < page.text.length; index += 1) {
    if (MARKS.has(page.text[index])) continue;
    text += page.text[index];
    from.push(index);
  }
  return { text, from };
}

export function locate(page: PageText, anchor: WebAnchor): { start: number; end: number } | null {
  const exact = matchable(anchor.exact).trim();
  if (!exact) return null;
  const prefix = matchable(anchor.prefix).trimStart();
  const suffix = matchable(anchor.suffix).trimEnd();
  const { text, from } = readable(page);
  const hits: number[] = [];
  for (let at = text.indexOf(exact); at >= 0; at = text.indexOf(exact, at + 1)) hits.push(at);
  const inContext = hits.filter((at) => text.slice(0, at).endsWith(prefix) && text.slice(at + exact.length).startsWith(suffix));
  const best = inContext.sort((a, b) => Math.abs(from[a] - anchor.start_utf16) - Math.abs(from[b] - anchor.start_utf16))[0] ?? (hits.length === 1 ? hits[0] : undefined);
  if (best === undefined) return null;
  return { start: from[best], end: from[best + exact.length - 1] + 1 };
}

export function rangeOf(page: PageText, start: number, end: number): Range | null {
  let first = start;
  while (first < end && !page.at[first]) first += 1;
  let last = end - 1;
  while (last >= first && !page.at[last]) last -= 1;
  const from = page.at[first];
  const to = page.at[last];
  if (!from || !to) return null;
  const range = document.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset + 1);
  return range;
}
