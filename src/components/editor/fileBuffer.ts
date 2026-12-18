import { bridgeApi } from "../../api";
import { errorMessage, friendlyError } from "../../errors";

export type FileState = "clean" | "dirty" | "saving" | "conflict" | "error";

export interface FileBuffer {
  path: string;
  baseSha: string;
  saved: string;
  binary: boolean;
  tooLarge: boolean;
  sizeBytes: number;
  seed: number;
  state: FileState;
  message?: string;
}

export const isReadOnly = (buffer: FileBuffer): boolean => buffer.binary || buffer.tooLarge;

export const isDirty = (buffer: FileBuffer): boolean =>
  buffer.state === "dirty" || buffer.state === "conflict" || (buffer.state === "error" && buffer.baseSha !== "");

const fileName = (path: string): string => path.split("/").filter(Boolean).pop() ?? path;

export async function loadBuffer(workspaceId: string, path: string, seed = 0): Promise<FileBuffer> {
  try {
    const file = await bridgeApi.readWorkspaceFile(workspaceId, path);
    return {
      path,
      baseSha: file.sha256,
      saved: file.content,
      binary: file.binary,
      tooLarge: file.tooLarge,
      sizeBytes: file.sizeBytes,
      seed,
      state: "clean",
    };
  } catch (error) {
    return {
      path, baseSha: "", saved: "", binary: false, tooLarge: false, sizeBytes: 0,
      seed, state: "error", message: friendlyError(error, `Couldn't open ${fileName(path)}.`),
    };
  }
}

export async function saveBuffer(workspaceId: string, buffer: FileBuffer, content: string, force = false): Promise<FileBuffer> {
  try {
    const base = force ? (await bridgeApi.readWorkspaceFile(workspaceId, buffer.path)).sha256 : buffer.baseSha;
    const { sha256 } = await bridgeApi.writeWorkspaceFile(workspaceId, buffer.path, content, base);
    return { ...buffer, baseSha: sha256, saved: content, state: "clean", message: undefined };
  } catch (error) {
    const raw = errorMessage(error);
    const conflict = raw.includes("changed on disk") || raw.includes("no longer exists");
    const message = friendlyError(raw, conflict ? `${fileName(buffer.path)} changed on disk since you opened it.` : `Couldn't save ${fileName(buffer.path)}.`);
    return { ...buffer, state: conflict ? "conflict" : "error", message };
  }
}

export function stateAfterEdit(buffer: FileBuffer, value: string): FileState | null {
  if (buffer.state === "error") return buffer.baseSha && value === buffer.saved ? "clean" : null;
  if (buffer.state !== "clean" && buffer.state !== "dirty") return null;
  const next: FileState = value === buffer.saved ? "clean" : "dirty";
  return next === buffer.state ? null : next;
}

export function settleSave(result: FileBuffer, live: string | undefined): FileBuffer {
  if (result.state !== "clean" || live === undefined || live === result.saved) return result;
  return { ...result, state: "dirty" };
}

export function statusLabel(buffer: FileBuffer): string {
  if (buffer.tooLarge) return "Too large to edit";
  if (buffer.binary) return "Binary — read only";
  switch (buffer.state) {
    case "saving": return "Saving";
    case "conflict": return buffer.message ?? "Changed on disk";
    case "error": return buffer.message ?? "Could not save";
    case "dirty": return "Unsaved changes";
    default: return "Saved";
  }
}
