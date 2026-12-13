import type { PagesEnv } from "./env";

/** Where the viewer's `index.html` takes the page's head and boot data. */
export const HEAD_MARKER = "<!--bridge:head-->";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
}

/** JSON safe inside `<script type="application/json">`: no `<` can close the tag. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export interface Shell {
  /** Shown in the tab; for a private or unknown page always the generic one. */
  title: string;
  /** Link-preview description; only public pages have one. */
  description?: string;
  /** What the viewer needs to start, read from `#bridge-boot`. */
  boot: Record<string, unknown>;
}

/** The viewer build's `index.html`, and a short fingerprint of it for ETags. */
export async function viewerTemplate(env: PagesEnv, origin: string): Promise<{ html: string; build: string }> {
  const html = await (await env.ASSETS.fetch(new Request(`${origin}/index.html`))).text();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html)));
  return { html, build: Array.from(digest.slice(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join("") };
}

/** The viewer's page with this page's head and boot data put in. */
export function renderShell(template: string, shell: Shell): string {
  const head = [
    `<title>${escapeHtml(shell.title)}</title>`,
    `<meta property="og:title" content="${escapeHtml(shell.title)}">`,
    ...(shell.description ? [`<meta name="description" content="${escapeHtml(shell.description)}">`, `<meta property="og:description" content="${escapeHtml(shell.description)}">`] : []),
    `<script type="application/json" id="bridge-boot">${scriptJson(shell.boot)}</script>`,
  ].join("");
  // Any <title> the build left is replaced, so a page never carries two.
  return template.replace(/<title>[^<]*<\/title>/i, "").replace(HEAD_MARKER, head);
}
