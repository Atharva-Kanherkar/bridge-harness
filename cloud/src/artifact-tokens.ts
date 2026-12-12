/**
 * Artifact capability tokens: public link tokens and email invite tokens.
 * Only their SHA-256 is looked up; a public token is also kept encrypted
 * (AES-256-GCM under `ARTIFACT_TOKEN_KEY`) so its owner can copy the link
 * again later. A token is never logged or stored in plaintext.
 */
import type { Env } from "./env";
import { HttpError } from "./http";

const encoder = new TextEncoder();
const IV_BYTES = 12;
/**
 * The key label stamped into an envelope. Opening tries the current key and
 * then `_PREV` whatever the label says, so rotation needs no relabelling.
 */
const KID = "k1";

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

async function aesKey(bytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function unavailable(): HttpError {
  return new HttpError(503, "artifacts_unavailable");
}

/** Whether public links can be turned on: the token key is set and valid. */
export function tokenKeyReady(env: Env): boolean {
  return keyBytes(env.ARTIFACT_TOKEN_KEY) !== null;
}

/**
 * `v1:<kid>:<iv>:<ciphertext>`, bound to the artifact id so an envelope
 * copied onto another artifact does not open.
 */
export async function sealToken(env: Env, artifactId: string, token: string): Promise<string> {
  const bytes = keyBytes(env.ARTIFACT_TOKEN_KEY);
  if (!bytes) throw unavailable();
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(artifactId) },
      await aesKey(bytes),
      encoder.encode(token),
    ),
  );
  return `v1:${KID}:${base64(iv)}:${base64(sealed)}`;
}

/**
 * The token in an envelope, trying the current key and then `_PREV`. Null
 * when it does not open: a damaged envelope, or both keys rotated past it.
 * Throws 503 when no key is set at all.
 */
export async function openToken(env: Env, artifactId: string, envelope: string): Promise<string | null> {
  const current = keyBytes(env.ARTIFACT_TOKEN_KEY);
  const previous = keyBytes(env.ARTIFACT_TOKEN_KEY_PREV);
  if (!current && !previous) throw unavailable();
  const parts = envelope.split(":");
  if (parts.length !== 4 || parts[0] !== "v1" || !/^k[0-9]{1,3}$/.test(parts[1] ?? "")) return null;
  const iv = fromBase64(parts[2] ?? "");
  const sealed = fromBase64(parts[3] ?? "");
  if (!iv || iv.length !== IV_BYTES || !sealed) return null;
  for (const bytes of [current, previous]) {
    if (!bytes) continue;
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(artifactId) },
        await aesKey(bytes),
        sealed,
      );
      return new TextDecoder().decode(plain);
    } catch {
      // Not this key; try the next.
    }
  }
  return null;
}

/**
 * Ask `bridge-pages` to drop cached responses carrying these tags. Only
 * removals call this (unpublish, link reset or off, unshare, takedown, a
 * policy kill switch); a failure is logged, since every public response
 * already expires from the edge cache within 30 s.
 */
export async function enqueuePurge(env: Env, tags: string[]): Promise<void> {
  if (!env.PAGES_PURGE || tags.length === 0) return;
  try {
    await env.PAGES_PURGE.enqueueTags(tags);
  } catch (error) {
    console.log(JSON.stringify({ event: "purge_enqueue_failed", tags: tags.length, error: String(error) }));
  }
}
