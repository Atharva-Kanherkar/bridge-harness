import { HttpError } from "../../src/http";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const bytesToBase64 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};
export const base64ToBytes = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), char => char.charCodeAt(0));
export const textToBase64 = (text: string): string => bytesToBase64(encoder.encode(text));
const toUrl = (text: string) => text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fromUrl = (text: string) => text.replaceAll("-", "+").replaceAll("_", "/");

export function randomToken(bytes = 32): string {
  return toUrl(bytesToBase64(crypto.getRandomValues(new Uint8Array(bytes))));
}

async function derive(secret: string | undefined, purpose: string, usage: "seal" | "sign"): Promise<CryptoKey> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = base64ToBytes(secret ?? "");
  } catch {
    raw = new Uint8Array();
  }
  if (raw.length !== 32) throw new HttpError(503, "keys_unavailable");
  const root = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const from = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(`bridge-projects:${usage}:${purpose}`) };
  return usage === "seal"
    ? crypto.subtle.deriveKey(from, root, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
    : crypto.subtle.deriveKey(from, root, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
}

/**
 * Encrypts `text` for one owner and one name. Both are part of what is
 * authenticated, so a stored value cannot be moved to another project or
 * passed off as another key.
 */
export async function seal(secret: string | undefined, owner: string, name: string, text: string): Promise<string> {
  const key = await derive(secret, owner, "seal");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(`${owner}\n${name}`) }, key, encoder.encode(text));
  return `${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(body))}`;
}

export async function unseal(secret: string | undefined, owner: string, name: string, sealed: string): Promise<string> {
  const key = await derive(secret, owner, "seal");
  const [iv = "", body = ""] = sealed.split(".");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(iv), additionalData: encoder.encode(`${owner}\n${name}`) },
    key,
    base64ToBytes(body),
  );
  return decoder.decode(plain);
}

/** A signed, expiring note to ourselves, carried through a browser. */
export async function signState(secret: string | undefined, purpose: string, data: Record<string, string>, ttlMs: number, now = Date.now()): Promise<string> {
  const key = await derive(secret, purpose, "sign");
  const body = toUrl(textToBase64(JSON.stringify({ ...data, exp: now + ttlMs })));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `${body}.${toUrl(bytesToBase64(mac))}`;
}

export async function readState(secret: string | undefined, purpose: string, state: string | null, now = Date.now()): Promise<Record<string, string> | null> {
  const [body, mac, extra] = (state ?? "").split(".");
  if (!body || !mac || extra !== undefined) return null;
  const key = await derive(secret, purpose, "sign");
  try {
    if (!(await crypto.subtle.verify("HMAC", key, base64ToBytes(fromUrl(mac)), encoder.encode(body)))) return null;
    const data = JSON.parse(decoder.decode(base64ToBytes(fromUrl(body)))) as Record<string, string> & { exp: number };
    return data.exp > now ? data : null;
  } catch {
    return null;
  }
}

export const randomHex = (bytes: number): string => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
