import { textToBase64 } from "./crypto";

/** Shorter values would blank ordinary words and hide nothing worth hiding. */
const SHORTEST = 6;

export type KeyValues = ReadonlyMap<string, string>;

/** The forms a value takes when a program prints or sends it. */
function forms(value: string): string[] {
  const inner = value.trim();
  const encoded = textToBase64(inner).replace(/=+$/, "");
  return [value, inner, JSON.stringify(inner).slice(1, -1), encodeURIComponent(inner), encoded, encoded.replaceAll("+", "-").replaceAll("/", "_")];
}

function* secretForms(keys: KeyValues): Generator<[string, string]> {
  for (const [name, value] of keys) {
    const inner = value.trim();
    if (inner.length < SHORTEST) continue;
    for (const form of new Set(forms(value))) yield [name, form];
    // A key file spans lines, and tools print them one at a time.
    for (const line of inner.includes("\n") ? inner.split("\n").map(part => part.trim()) : []) {
      if (line.length >= 24 && !line.startsWith("-----")) yield [name, line];
    }
  }
}

/** `text` with every key's value replaced by its name. */
export function redact(text: string, keys: KeyValues): string {
  const found = [...secretForms(keys)].toSorted((left, right) => right[1].length - left[1].length);
  return found.reduce((clean, [name, form]) => clean.replaceAll(form, `[${name}]`), text);
}

/** The name of a key whose value is in `text`, if any. */
export function keyIn(text: string, keys: KeyValues): string | null {
  for (const [name, form] of secretForms(keys)) if (text.includes(form)) return name;
  return null;
}
