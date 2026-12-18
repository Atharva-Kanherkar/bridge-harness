import type { PagesEnv } from "./env";

export const HEAD_MARKER = "<!--bridge:head-->";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
}

export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export interface Shell {
  title: string;
  description?: string;
  boot: Record<string, unknown>;
}

export async function viewerTemplate(env: PagesEnv, origin: string): Promise<{ html: string; build: string }> {
  const html = await (await env.ASSETS.fetch(new Request(`${origin}/index.html`))).text();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html)));
  return { html, build: Array.from(digest.slice(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join("") };
}

export function renderShell(template: string, shell: Shell): string {
  const head = [
    `<title>${escapeHtml(shell.title)}</title>`,
    `<meta property="og:title" content="${escapeHtml(shell.title)}">`,
    ...(shell.description ? [`<meta name="description" content="${escapeHtml(shell.description)}">`, `<meta property="og:description" content="${escapeHtml(shell.description)}">`] : []),
    `<script type="application/json" id="bridge-boot">${scriptJson(shell.boot)}</script>`,
  ].join("");
  return template.replace(/<title>[^<]*<\/title>/i, "").replace(HEAD_MARKER, head);
}
