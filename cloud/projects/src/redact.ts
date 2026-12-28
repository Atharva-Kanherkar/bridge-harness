import { textToBase64 } from "./crypto";

/** Shorter values would blank ordinary words and hide nothing worth hiding. */
const SHORTEST = 6;

export type KeyValues = ReadonlyMap<string, string>;

const SECRET_NAME = /key|token|secret|pass|pwd|cred|auth|private|salt/i;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * A whole .env file also holds plain settings, such as an address, a mode or a
 * sender. They are in the repository too, so to hide them would blank ordinary
 * words and refuse good pull requests.
 */
function isSetting(name: string, value: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (!URL.canParse(value)) return false;
    const { hostname, username, password, pathname, search, hash } = new URL(value);
    if (LOCAL.test(hostname)) return true;
    // Some addresses are secret for a long part in their path.
    return !username && !password && !search && !hash && pathname.split("/").every(part => /^[a-z0-9._-]{0,16}$/.test(part));
  }
  return !SECRET_NAME.test(name) && /^([a-z]{1,14}\d{0,2}([-_. ][a-z]{0,14}\d{0,2})*|[\w.+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+)$/i.test(value);
}

/** The forms a value takes when a program prints or sends it. */
function forms(value: string): string[] {
  const inner = value.trim();
  const encoded = textToBase64(inner).replace(/=+$/, "");
  return [value, inner, JSON.stringify(inner).slice(1, -1), encodeURIComponent(inner), encoded, encoded.replaceAll("+", "-").replaceAll("/", "_")];
}

function* secretForms(keys: KeyValues): Generator<[string, string]> {
  for (const [name, value] of keys) {
    const inner = value.trim();
    if (inner.length < SHORTEST || isSetting(name, inner)) continue;
    for (const form of new Set(forms(value))) yield [name, form];
    // A key file spans lines, and tools print them one at a time.
    for (const line of inner.includes("\n") ? inner.split("\n").map(part => part.trim()) : []) {
      if (line.length >= 24 && !line.startsWith("-----")) yield [name, line];
    }
  }
}

/** `text` with every secret value replaced by its name. */
export function redact(text: string, keys: KeyValues): string {
  const found = [...secretForms(keys)].toSorted((left, right) => right[1].length - left[1].length);
  return found.reduce((clean, [name, form]) => clean.replaceAll(form, `[${name}]`), text);
}

/** The name of a key whose value is in `text`, if any. */
export function keyIn(text: string, keys: KeyValues): string | null {
  for (const [name, form] of secretForms(keys)) if (text.includes(form)) return name;
  return null;
}
