// Exporting a published page as files, entirely in the reader's browser (A10).
// Shared by the web viewer and Bridge Notes: string work, plus the DOM step
// that turns a rendered page into static, self-contained HTML.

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
const IMAGE_LINE = /^( {0,3}!\[([^\]]*)\]\()assets\/([0-9a-f]{16})\.(?:png|jpg|gif|webp|svg)\)\s*$/;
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
 * their portable form (a database a GFM table, a page link a web link, or a
 * `bridge://a/` link when no pages origin is known).
 * Image lines keep their readable relative `assets/` reference, or become
 * the `data:` URI `images` has for them, so the file needs nothing beside it.
 */
export function exportMarkdown(bundle: ExportBundle, origin: string | null, images?: ReadonlyMap<string, string>): string {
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
    const image = images ? IMAGE_LINE.exec(line) : null;
    const source = image ? images?.get(image[3] ?? "") : undefined;
    if (image && source) {
      out.push(`${image[1]}${source})`);
      continue;
    }
    const page = PAGE.exec(line);
    if (page) {
      const title = unescapeText(page[2] ?? "") || "Untitled";
      out.push(`[${title.replace(/[[\]\\]/g, "\\$&")}](${origin ? `${origin}/a/${page[1]}` : `bridge://a/${page[1]}`})`);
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

// ---------------------------------------------------------------- DOM

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

/** An image's type and bytes, or null when it does not load or is not an image. */
async function imageBytes(src: string, fetcher: typeof fetch): Promise<{ type: string; bytes: Uint8Array } | null> {
  try {
    const response = await fetcher(src, { credentials: "same-origin" });
    const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!response.ok || !IMAGE_TYPE.test(type)) return null;
    return { type, bytes: new Uint8Array(await response.arrayBuffer()) };
  } catch {
    return null;
  }
}

const dataPrefix = (type: string) => `data:${type};base64,`;

function dataUri({ type, bytes }: { type: string; bytes: Uint8Array }): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return `${dataPrefix(type)}${btoa(binary)}`;
}

/** At most this many images download at once. */
const IMAGE_FETCHES = 4;

const FRAME_MARK = "data-export-frame";

/**
 * The article as static, self-contained HTML: interactive blocks (and the
 * notices that stand in for them) become sandboxed frames of their own HTML,
 * the page's images become `data:` URIs within the size cap, `/`-relative
 * links resolve against `origin` when one is given, and no script, other
 * frame or inline handler survives.
 */
export async function staticHtml(article: HTMLElement, sources: ReadonlyMap<string, string>, fetcher: typeof fetch = fetch, origin: string | null = null): Promise<string> {
  const copy = article.cloneNode(true) as HTMLElement;
  for (const node of [...copy.querySelectorAll("script, iframe, object, embed, template, noscript")]) node.remove();
  for (const block of [...copy.querySelectorAll<HTMLElement>("[data-export-block]")]) {
    // A running block or, on a site that runs none, its notice: both become the block's own frame.
    const html = sources.get(block.dataset.exportBlock ?? "");
    block.removeAttribute("data-export-block");
    if (html === undefined) continue;
    const holder = copy.ownerDocument.createElement("div");
    holder.innerHTML = sandboxFrame(html);
    holder.firstElementChild?.setAttribute(FRAME_MARK, "");
    block.replaceWith(...holder.childNodes);
  }
  for (const element of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || ((name === "href" || name === "src" || name === "xlink:href") && /^\s*javascript:/i.test(attribute.value))) element.removeAttribute(attribute.name);
    }
    element.removeAttribute("aria-busy");
  }
  // A saved file has no site behind it: `/a/<id>` links go back to the viewer; `#` links stay.
  for (const link of origin ? copy.querySelectorAll<HTMLAnchorElement>("a[href]") : []) {
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("/") && !href.startsWith("//")) link.setAttribute("href", new URL(href, origin ?? undefined).href);
  }
  for (const frame of [...copy.querySelectorAll("iframe")]) if (!frame.hasAttribute(FRAME_MARK)) frame.remove();
  for (const frame of [...copy.querySelectorAll(`[${FRAME_MARK}]`)]) frame.removeAttribute(FRAME_MARK);
  // Each URL downloads once, a few at a time, and every place it shows is
  // charged against the cap before its `data:` URI is built, so a page past
  // the cap stops early instead of filling the tab.
  const uses = new Map<string, HTMLImageElement[]>();
  for (const image of copy.querySelectorAll<HTMLImageElement>("img")) {
    const src = image.getAttribute("src") ?? "";
    if (src.startsWith("data:")) continue;
    image.removeAttribute("loading");
    image.removeAttribute("srcset");
    uses.set(src, [...(uses.get(src) ?? []), image]);
  }
  const alt = (image: HTMLImageElement) => image.replaceWith(copy.ownerDocument.createTextNode(image.getAttribute("alt") ?? ""));
  let size = new TextEncoder().encode(copy.outerHTML).length;
  const queue = [...uses.entries()];
  let stopped = false;
  const worker = async () => {
    for (let next = queue.shift(); next && !stopped; next = queue.shift()) {
      const [src, images] = next;
      const image = src ? await imageBytes(src, fetcher) : null;
      if (stopped) return;
      if (!image) {
        images.forEach(alt);
        continue;
      }
      const each = dataPrefix(image.type).length + Math.ceil(image.bytes.length / 3) * 4 - src.length;
      size += each * images.length;
      if (size > HTML_EXPORT_LIMIT) {
        stopped = true;
        throw new ExportTooLarge(size);
      }
      const uri = dataUri(image);
      for (const element of images) element.setAttribute("src", uri);
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMAGE_FETCHES, queue.length) }, worker));
  return copy.outerHTML;
}

/** The page's own stylesheets as text; a sheet the browser will not read is left out. */
export function pageCss(doc: Document = document): string {
  const parts: string[] = [];
  for (const sheet of [...doc.styleSheets]) {
    try {
      parts.push([...sheet.cssRules].map((rule) => rule.cssText).join("\n"));
    } catch {
      // Another origin's sheet: its rules are not readable, and not needed.
    }
  }
  return parts.join("\n");
}

export function download(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

