/**
 * Artifact capability tokens: public link tokens and email invite tokens.
 * Only their SHA-256 is looked up. A public link token is also kept sealed
 * (AES-256-GCM under `ARTIFACT_TOKEN_KEY`) so its owner can copy the link
 * again; an invite token is not, so a database read plus the key never yields
 * a live invite (copying an invite again mints a new one). A token is never
 * logged or stored in plaintext.
 */
import type { Env } from "./env";
import { HttpError } from "./http";

const encoder = new TextEncoder();
const IV_BYTES = 12;
/** What a sealed token is for, bound into its additional data. */
const PUBLIC_LINK = "artifact-public-link";

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function fromBase64(text: string): Uint8Array | null {
  try {
    const raw = atob(text);
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** An invite token: `ainv_` plus 43 base64url characters of 32 random bytes (the invite's id is a shorter `ainv_`). */
export function newInviteToken(): string {
  return "ainv_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export const INVITE_TOKEN = /^ainv_[A-Za-z0-9_-]{43}$/;

/** Lowercase 64-hex SHA-256 of a token, the only form looked up. */
export async function tokenHash(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function keyBytes(secret: string | undefined): Uint8Array | null {
  if (!secret) return null;
  const bytes = fromBase64(secret.trim());
  return bytes && bytes.length === 32 ? bytes : null;
}

interface TokenKey {
  /** The key's label: the first 8 hex of its SHA-256, so an envelope names the key that sealed it. */
  kid: string;
  key: CryptoKey;
}

/** Imported keys, once per isolate per secret. */
const imported = new Map<string, Promise<TokenKey>>();

function tokenKey(secret: string | undefined): Promise<TokenKey> | null {
  const bytes = keyBytes(secret);
  if (!bytes || !secret) return null;
  let key = imported.get(secret);
  if (!key) {
    key = (async () => {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const kid = Array.from(digest.slice(0, 4), (byte) => byte.toString(16).padStart(2, "0")).join("");
      return { kid, key: await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]) };
    })();
    imported.set(secret, key);
  }
  return key;
}

function unavailable(): HttpError {
  return new HttpError(503, "artifacts_unavailable");
}

/** Whether public links can be turned on: the token key is set and valid. */
export function tokenKeyReady(env: Env): boolean {
  return keyBytes(env.ARTIFACT_TOKEN_KEY) !== null;
}

/**
 * `v1:<kid>:<iv>:<ciphertext>`, bound to its kind and the artifact id so an
 * envelope copied onto another artifact, or used as another kind of token,
 * does not open.
 */
export async function sealPublicToken(env: Env, artifactId: string, token: string): Promise<string> {
  const current = tokenKey(env.ARTIFACT_TOKEN_KEY);
  if (!current) throw unavailable();
  const { kid, key } = await current;
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(`${PUBLIC_LINK}:${artifactId}`) }, key, encoder.encode(token)),
  );
  return `v1:${kid}:${base64(iv)}:${base64(sealed)}`;
}

/**
 * The token in an envelope, opened with the key its label names (the current
 * key or `_PREV`). `resealed` is set when it opened under `_PREV`: the caller
 * stores it so the link survives the next rotation. Null when the envelope is
 * damaged or names a key that is no longer configured; rotating twice without
 * reading a link in between needs a backfill (`docs/artifacts.md`). Throws
 * 503 when no key is set at all.
 */
export async function openPublicToken(
  env: Env,
  artifactId: string,
  envelope: string,
): Promise<{ token: string; resealed: string | null } | null> {
  const current = tokenKey(env.ARTIFACT_TOKEN_KEY);
  const previous = tokenKey(env.ARTIFACT_TOKEN_KEY_PREV);
  if (!current && !previous) throw unavailable();
  const parts = envelope.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  const iv = fromBase64(parts[2] ?? "");
  const sealed = fromBase64(parts[3] ?? "");
  if (!iv || iv.length !== IV_BYTES || !sealed) return null;
  const now = current ? await current : null;
  const before = previous ? await previous : null;
  const chosen = now?.kid === parts[1] ? now : before?.kid === parts[1] ? before : null;
  if (!chosen) return null;
  let token: string;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(`${PUBLIC_LINK}:${artifactId}`) },
      chosen.key,
      sealed,
    );
    token = new TextDecoder().decode(plain);
  } catch {
    return null;
  }
  const resealed = chosen !== now && now ? await sealPublicToken(env, artifactId, token) : null;
  return { token, resealed };
}

/**
 * Ask `bridge-pages` to drop cached responses carrying these tags. Only
 * removals call this (unpublish, link reset or off, unshare, takedown, a
 * policy kill switch); a failure is logged, since every public response
 * already expires from the edge cache within 30 s.
 */
/**
 * Recheck these people's open viewer tickets at once (their `u:<person>`
 * markers) after a narrowing change to what they belong to. Past the cap, the
 * markers' 30 s lifetime still ends access.
 */
export async function purgePeople(env: Env, personIds: Iterable<string>): Promise<void> {
  await enqueuePurge(env, [...new Set(personIds)].slice(0, PEOPLE_PURGE_CAP).map((id) => `u:${id}`));
}

/** The purge queue sends at most about 500 tags inside its 60 s. */
export const PEOPLE_PURGE_CAP = 500;

export async function enqueuePurge(env: Env, tags: string[]): Promise<void> {
  if (!env.PAGES_PURGE || tags.length === 0) return;
  try {
    await env.PAGES_PURGE.enqueueTags(tags);
  } catch (error) {
    console.log(JSON.stringify({ event: "purge_enqueue_failed", tags: tags.length, error: String(error) }));
  }
}
