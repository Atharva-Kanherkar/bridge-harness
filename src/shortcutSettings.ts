// The person's own keyboard choices: the chords they changed, and whether
// holding Space dictates. Stored on this Mac and shared by every open screen.

import { useSyncExternalStore } from "react";
import { acceleratorFor, chordFromStroke, chordProblem, isCustomized, isRebindable, setCustomChords, SHORTCUTS, shortcutFor, type Chord, type ChordProblem, type CommandId, type CustomChords } from "./keymap";

export const CHORDS_STORAGE_KEY = "bridge.shortcuts.chords";
export const HOLD_SPACE_STORAGE_KEY = "bridge.shortcuts.holdSpaceToDictate";

/** How the sheet and the settings page write the gesture. */
export const HOLD_SPACE_KEYS = "hold space";

const listeners = new Set<() => void>();
let version = 0;
let recording = false;

function readStored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStored(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Without storage the choice still holds until Bridge closes.
  }
}

function parseChord(value: unknown): Chord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { key, code, meta, alt, shift } = value as Record<string, unknown>;
  if (typeof key !== "string" || !key || meta !== true) return undefined;
  // Re-derived from the keys a person can press, so a damaged entry cannot bind anything else.
  const chord = chordFromStroke({ key, code: typeof code === "string" ? code : "", metaKey: true, ctrlKey: false, altKey: alt === true, shiftKey: shift === true });
  return chord && acceleratorFor(chord) === acceleratorFor({ key, meta: true, alt: alt === true, shift: shift === true }) ? chord : undefined;
}

export function parseCustomChords(stored: string | null): CustomChords {
  if (!stored) return {};
  let value: unknown;
  try { value = JSON.parse(stored); } catch { return {}; }
  if (typeof value !== "object" || value === null) return {};
  const chords: CustomChords = {};
  for (const shortcut of SHORTCUTS) {
    const chord = isRebindable(shortcut) ? parseChord((value as Record<string, unknown>)[shortcut.id]) : undefined;
    if (chord) chords[shortcut.id] = chord;
  }
  return chords;
}

let chords = parseCustomChords(readStored(CHORDS_STORAGE_KEY));
let holdSpace = readStored(HOLD_SPACE_STORAGE_KEY) !== "off";
setCustomChords(chords);

function changed(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function reload(): void {
  chords = parseCustomChords(readStored(CHORDS_STORAGE_KEY));
  holdSpace = readStored(HOLD_SPACE_STORAGE_KEY) !== "off";
  setCustomChords(chords);
  changed();
}

function saveChords(next: CustomChords): void {
  chords = next;
  setCustomChords(next);
  writeStored(CHORDS_STORAGE_KEY, Object.keys(next).length ? JSON.stringify(next) : null);
  changed();
}

/** Give a command a new chord. Returns why not, and changes nothing, when it cannot have it. */
export function rebind(id: CommandId, chord: Chord): ChordProblem | undefined {
  const problem = chordProblem(id, chord);
  if (problem) return problem;
  const next = { ...chords };
  const original = SHORTCUTS.find(shortcut => shortcut.id === id)?.chord;
  if (original && acceleratorFor(original) === acceleratorFor(chord)) delete next[id];
  else next[id] = chord;
  saveChords(next);
  return undefined;
}

/** Back to the chord Bridge ships, unless another command was given it since. */
export function resetChord(id: CommandId): ChordProblem | undefined {
  const original = SHORTCUTS.find(shortcut => shortcut.id === id);
  if (!original || !isCustomized(id)) return undefined;
  const problem = chordProblem(id, original.chord);
  if (problem?.kind === "taken") return problem;
  const next = { ...chords };
  delete next[id];
  saveChords(next);
  return undefined;
}

export function resetAllChords(): void {
  saveChords({});
}

export function setHoldSpaceToDictate(on: boolean): void {
  holdSpace = on;
  writeStored(HOLD_SPACE_STORAGE_KEY, on ? null : "off");
  changed();
}

/** While a new chord is being pressed, the menu's copy of the old one must not run. */
export function setRecordingChord(on: boolean): void { recording = on; }
export function isRecordingChord(): boolean { return recording; }

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("storage", reload);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", reload);
  };
}

/** Re-renders when any chord changes. The value only identifies the revision. */
export function useShortcutRevision(): number {
  return useSyncExternalStore(subscribe, () => version);
}

export function useHoldSpaceToDictate(): boolean {
  return useSyncExternalStore(subscribe, () => holdSpace);
}

/** Every chord the native menu shows, as it spells them. */
export function menuAccelerators(): Record<string, string> {
  return Object.fromEntries(SHORTCUTS.flatMap(({ id }) => {
    const { accelerator } = shortcutFor(id);
    return accelerator ? [[id, accelerator]] : [];
  }));
}
