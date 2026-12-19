// Exporting a published page as files, entirely in the reader's browser (A10).
// Pure string work shared by the web viewer and, in A10 part 2, Bridge Notes.

/** The bundle fields export reads. */
export interface ExportBundle {
  title: string;
  markdown: string;
  databases: {
    blockId: string;
    title: string;
    columns: { id: string; name: string }[];
    rows: { title: string; cells: Record<string, unknown> }[];
    truncated: boolean;
    totalRows: number;
  }[];
}

/** One HTML file may be at most this many UTF-8 bytes. */
export const HTML_EXPORT_LIMIT = 50 * 1024 * 1024;

export class ExportTooLarge extends Error {
  constructor(readonly bytes: number) {
    super("This page is too large to export as one HTML file.");
    this.name = "ExportTooLarge";
  }
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const DATABASE = /^ {0,3}<database block="(db-\d+)">([^<]*)<\/database>\s*$/;
const PAGE = /^ {0,3}<page\s+url="bridge:\/\/a\/(art_[A-Za-z0-9]{24})"\s*>([^<]*)<\/page>\s*$/;
const UNESCAPE: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
const unescapeText = (text: string) => text.replace(/&(?:lt|gt|quot|#39|amp);/g, (entity) => UNESCAPE[entity] ?? entity);

/** A value as one GFM table cell: no pipe or line break can end it early. */
function cell(value: unknown): string {
  const text =
    value === null || value === undefined
      ? ""
      : Array.isArray(value)
        ? value.map((item) => (typeof item === "object" && item !== null ? JSON.stringify(item) : String(item))).join(", ")
        : typeof value === "boolean"
          ? value
            ? "Yes"
            : "No"
          : typeof value === "object"
            ? JSON.stringify(value)
            : String(value);
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function table(database: ExportBundle["databases"][number] | undefined, title: string): string {
  if (!database) return `**${cell(title) || "Database"}**`;
  const header = ["Name", ...database.columns.map((column) => cell(column.name))];
  const lines = [
    `**${cell(database.title || title) || "Database"}**`,
    "",
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...database.rows.map((row) => `| ${[cell(row.title), ...database.columns.map((column) => cell(row.cells[column.id]))].join(" | ")} |`),
  ];
  if (database.truncated) lines.push("", `Showing ${database.rows.length} of ${database.totalRows} rows.`);
  return lines.join("\n");
}

/**
 * The page as plain Markdown: Notes-only lines outside code fences become
 * their portable form (a database a GFM table, a page link a web link).
 * Image lines keep their readable relative `assets/` reference.
 */
export function exportMarkdown(bundle: ExportBundle, origin: string): string {
  const lines = bundle.markdown.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    if (fence) {
      out.push(line);
      if (new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(line)) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1] ?? "```";
      out.push(line);
      continue;
    }
    const database = DATABASE.exec(line);
    if (database) {
      out.push(table(bundle.databases.find((candidate) => candidate.blockId === database[1]), unescapeText(database[2] ?? "")));
      continue;
    }
    const page = PAGE.exec(line);
    if (page) {
      const title = unescapeText(page[2] ?? "") || "Untitled";
      out.push(`[${title.replace(/[[\]\\]/g, "\\$&")}](${origin}/a/${page[1]})`);
      continue;
    }
    out.push(line);
  }
  const body = out.join("\n");
  return bundle.title && !/^#\s/.test(body.trimStart()) ? `# ${bundle.title}\n\n${body}` : body;
}

const ATTRIBUTE: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ATTRIBUTE[char] ?? char);

/** What a block's frame may do inside an exported file: run its own inline code, reach nothing. */
export const BLOCK_FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'";

/**
 * An interactive block as a sandboxed frame of its own: its scripts run on an
 * opaque origin, away from the exported file and the reader's disk, with a
 * policy that lets them load and send nothing.
 */
export function sandboxFrame(html: string, title = "Interactive block"): string {
  const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeHtml(BLOCK_FRAME_CSP)}"></head><body>${html}</body></html>`;
  return `<iframe sandbox="allow-scripts" title="${escapeHtml(title)}" srcdoc="${escapeHtml(doc)}" style="width:100%;min-height:320px;border:1px solid rgba(127,127,127,.25);border-radius:8px"></iframe>`;
}

/** One self-contained HTML file. Throws {@link ExportTooLarge} above {@link HTML_EXPORT_LIMIT}. */
export function htmlDocument({ title, css, body, dark = false }: { title: string; css: string; body: string; dark?: boolean }): string {
  // Inside <style> only `</style` can end the element, and `<!--` can start an escape state.
  const safeCss = css.replace(/<\/style/gi, "<\\/style").replace(/<!--/g, "<\\!--");
  const html = [
    "<!doctype html>",
    `<html lang="en"${dark ? ' class="dark"' : ""}>`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(title || "Untitled")}</title>`,
    `<style>${safeCss}</style>`,
    "</head>",
    `<body class="bg-background text-foreground antialiased"><main class="mx-auto flex max-w-3xl flex-col gap-6 px-6 py-10">${body}</main></body>`,
    "</html>",
  ].join("\n");
  const bytes = new TextEncoder().encode(html).length;
  if (bytes > HTML_EXPORT_LIMIT) throw new ExportTooLarge(bytes);
  return html;
}

/** A file name any system accepts: no path or reserved characters, at most 100 characters. */
export function fileName(title: string, extension: "md" | "html"): string {
  // oxlint-disable-next-line no-control-regex
  const base = Array.from(title.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, ""))
    .slice(0, 100)
    .join("")
    .trim();
  return `${base || "Untitled"}.${extension}`;
}
