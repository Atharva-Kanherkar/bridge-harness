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

/** A link preview: what Slack, X or iMessage show for the URL (A10). */
export interface Card {
  title: string;
  description: string;
  /** An absolute URL of a 1200x630 PNG. */
  image: string;
}

/** The card of a private page, and of an id that names nothing: no title, summary, org or author. */
export function genericCard(origin: string): Card {
  return { title: "A private page", description: "Sign in to Bridge to read it.", image: `${origin}/og-private.png` };
}

/** The card of an invite, which says nothing about the page it opens. */
export function inviteCard(origin: string): Card {
  return { ...genericCard(origin), title: "You're invited to a page in Bridge", description: "Sign in to open it." };
}

/**
 * The static image of a public page without its own. Chat apps keep an image
 * by its address, so the number goes up when the picture changes.
 */
export function fallbackImage(origin: string): string {
  return `${origin}/og-default.png?v=2`;
}

/** A public link's own preview image (A10 part 3). */
export function ogImage(origin: string, token: string, sha256: string): string {
  return `${origin}/p/${token}/og/${sha256}.png`;
}

/** The same image under the signed-in address, which never names the token. */
export function signedOutOgImage(origin: string, artifactId: string, sha256: string): string {
  return `${origin}/a/${artifactId}/og/${sha256}.png`;
}

/** Card text: no ASCII control characters, at most `max` characters. */
export function cardText(text: string, max: number): string {
  // oxlint-disable-next-line no-control-regex
  return Array.from(text.replace(/[\u0000-\u001f\u007f]/g, " ").trim()).slice(0, max).join("");
}

export interface Shell {
  /** Shown in the tab; for a private or unknown page always the generic one. */
  title: string;
  /** The link preview. */
  card: Card;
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
  const card = shell.card;
  const meta = (attr: "name" | "property", key: string, value: string) => `<meta ${attr}="${key}" content="${escapeHtml(value)}">`;
  const head = [
    `<title>${escapeHtml(shell.title)}</title>`,
    ...(card.description ? [meta("name", "description", card.description)] : []),
    meta("property", "og:type", "article"),
    meta("property", "og:site_name", "Bridge"),
    meta("property", "og:title", card.title),
    ...(card.description ? [meta("property", "og:description", card.description)] : []),
    meta("property", "og:image", card.image),
    meta("property", "og:image:width", "1200"),
    meta("property", "og:image:height", "630"),
    meta("name", "twitter:card", "summary_large_image"),
    meta("name", "twitter:title", card.title),
    ...(card.description ? [meta("name", "twitter:description", card.description)] : []),
    meta("name", "twitter:image", card.image),
    `<script type="application/json" id="bridge-boot">${scriptJson(shell.boot)}</script>`,
  ].join("");
  // Any <title> the build left is replaced, so a page never carries two.
  return template.replace(/<title>[^<]*<\/title>/i, "").replace(HEAD_MARKER, head);
}
