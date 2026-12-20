export type ArtifactLink = { kind: "artifact"; id: string } | { kind: "public"; token: string };

const APP = /^bridge:\/\/a\/(art_[A-Za-z0-9]{24})$/;
const WEB = /^\/(?:a\/(art_[A-Za-z0-9]{24})(?:\/v\/[0-9a-f]{64})?|p\/(pub_[A-Za-z0-9_-]{43}))(?:#[A-Za-z0-9_-]{1,128})?$/;

let configuredOrigin: string | null = null;

export function setPagesOrigin(origin: string | null | undefined): void {
  configuredOrigin = origin?.replace(/\/+$/, "") || null;
}

export function pagesOrigin(): string | null {
  return configuredOrigin;
}

export function parseArtifactLink(url: string, origin: string | null = configuredOrigin): ArtifactLink | undefined {
  const trimmed = url.trim();
  const app = APP.exec(trimmed);
  if (app) return { kind: "artifact", id: app[1] };
  if (!origin || trimmed.length < origin.length) return undefined;
  if (trimmed.slice(0, origin.length).toLowerCase() !== origin.toLowerCase()) return undefined;
  const web = WEB.exec(trimmed.slice(origin.length));
  if (web?.[1]) return { kind: "artifact", id: web[1] };
  if (web?.[2]) return { kind: "public", token: web[2] };
  return undefined;
}

export function isAppArtifactLink(url: string): boolean {
  return APP.test(url.trim());
}
