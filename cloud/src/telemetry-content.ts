const IV_BYTES = 12;
const KEY_BYTES = 32;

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

export function wrappingKeyBytes(secret: string | undefined): Uint8Array | null {
  if (!secret) return null;
  const bytes = fromBase64(secret.trim());
  return bytes && bytes.byteLength === KEY_BYTES ? bytes : null;
}

const encoder = new TextEncoder();

const keyLabel = (orgId: string) => encoder.encode(`bridge-telemetry-data-key:${orgId}`);

async function aesKey(bytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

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
