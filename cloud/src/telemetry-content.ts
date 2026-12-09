/**
 * Prompt and transcript bodies too long to keep inline are stored in R2,
 * encrypted with AES-256-GCM under a data key of their organization. The data
 * key is stored in that organization's telemetry object, wrapped by the
 * Worker secret `TELEMETRY_CONTENT_KEY`. Deleting the wrapped key (#1436)
 * leaves every body of that organization unreadable, even before the objects
 * themselves are gone.
 */

const IV_BYTES = 12;
const KEY_BYTES = 32;

/** A data key as the object stores it: both halves base64. */
export interface WrappedKey {
  iv: string;
  key: string;
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function fromBase64(text: string): Uint8Array | null {
  try {
    const raw = atob(text);
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

/** The secret's 32 bytes, or null when it is unset or not 32 bytes of base64. */
export function wrappingKeyBytes(secret: string | undefined): Uint8Array | null {
  if (!secret) return null;
  const bytes = fromBase64(secret.trim());
  return bytes && bytes.byteLength === KEY_BYTES ? bytes : null;
}

const encoder = new TextEncoder();

/** What a wrapped key is bound to, so one organization's key never unwraps as another's. */
const keyLabel = (orgId: string) => encoder.encode(`bridge-telemetry-data-key:${orgId}`);

async function aesKey(bytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** A fresh data key for an organization, wrapped by the secret. */
export async function newWrappedKey(wrapping: Uint8Array, orgId: string): Promise<WrappedKey> {
  const raw = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: keyLabel(orgId) },
    await aesKey(wrapping),
    raw,
  );
  return { iv: toBase64(iv), key: toBase64(new Uint8Array(sealed)) };
}

/** The organization's data key. Throws when the secret or the stored key does not match. */
export async function unwrapKey(wrapping: Uint8Array, orgId: string, wrapped: WrappedKey): Promise<CryptoKey> {
  const iv = fromBase64(wrapped.iv);
  const sealed = fromBase64(wrapped.key);
  if (!iv || !sealed) throw new Error("damaged data key");
  const raw = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: keyLabel(orgId) },
    await aesKey(wrapping),
    sealed,
  );
  return aesKey(new Uint8Array(raw));
}

/** `iv || ciphertext`, bound to the object key it is stored under. */
export async function sealBody(dataKey: CryptoKey, objectKey: string, text: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(objectKey) },
    dataKey,
    encoder.encode(text),
  );
  const out = new Uint8Array(IV_BYTES + sealed.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(sealed), IV_BYTES);
  return out;
}

/** The text, or null for a body that is too short, tampered with, or under another key. */
export async function openBody(dataKey: CryptoKey, objectKey: string, bytes: Uint8Array): Promise<string | null> {
  if (bytes.byteLength <= IV_BYTES) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, IV_BYTES), additionalData: encoder.encode(objectKey) },
      dataKey,
      bytes.slice(IV_BYTES),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
