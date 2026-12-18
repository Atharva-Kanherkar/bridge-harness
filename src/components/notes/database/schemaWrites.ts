import { bridgeApi } from "../../../api";
import { errorMessage } from "../../../errors";
import type { NoteDatabase, NoteOption, NoteOptionInput } from "../../../types";

const asInput = (option: NoteOption): NoteOptionInput => ({ id: option.id, name: option.name, color: option.color ?? null, group: option.group ?? null });

export function reconcileOptions(seen: string[], edited: NoteOptionInput[], stored: NoteOption[]): NoteOptionInput[] {
  const storedIds = new Set(stored.map(option => option.id));
  const editedIds = new Set(edited.flatMap(option => option.id ? [option.id] : []));
  const kept = edited.filter(option => !option.id || storedIds.has(option.id));
  const added = stored.filter(option => !seen.includes(option.id) && !editedIds.has(option.id)).map(asInput);
  return [...kept, ...added];
}

const CHANGED = "changed since they were read";
const ATTEMPTS = 3;

async function stored(databaseId: string, propertyId: string): Promise<NoteOption[]> {
  const page = await bridgeApi.readNotePage(databaseId);
  const property = page.database?.properties.find(candidate => candidate.id === propertyId);
  if (!property) throw new Error("this property no longer exists");
  return property.options ?? [];
}

async function writeOptions(databaseId: string, propertyId: string, build: (current: NoteOption[]) => NoteOptionInput[]): Promise<NoteDatabase> {
  for (let attempt = 1; ; attempt += 1) {
    const current = await stored(databaseId, propertyId);
    try {
      return await bridgeApi.updateDatabaseSchema({ id: databaseId, changes: [{ op: "setOptions", propertyId, options: build(current), base: current.map(option => option.id) }] });
    } catch (error) {
      if (attempt >= ATTEMPTS || !errorMessage(error).includes(CHANGED)) throw error;
    }
  }
}

export async function saveOptions(databaseId: string, propertyId: string, edited: NoteOptionInput[], seen: string[]): Promise<NoteDatabase> {
  return writeOptions(databaseId, propertyId, current => reconcileOptions(seen, edited, current));
}

export async function addOption(databaseId: string, propertyId: string, option: NoteOptionInput): Promise<NoteDatabase> {
  return writeOptions(databaseId, propertyId, current => [...current.map(asInput), option]);
}
